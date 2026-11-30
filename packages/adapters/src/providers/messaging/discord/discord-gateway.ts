import {
  abortableDelay,
  deadlineSignal,
  readBoundedJsonResponse,
  retry,
  withAbort,
} from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import {
  arrayField,
  asRecord,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import type { DiscordRequest } from "./discord-api.js";
import type { DiscordGatewayEvent, OpenDiscordGateway } from "./discord-gateway-socket.js";
import { isSnowflake } from "./discord-thread-id.js";

/** What the listener adds to a message, under `listener`, for the platform's room hooks. */
export interface DiscordListenerNotes {
  /** The message mentions the bot itself, or the role Discord made for it in that server. */
  mentionsBot: boolean;
  /** The channel's name. A thread's room is the channel it is in, so it has that channel's. */
  roomName: string | null;
}

export function discordListenerNotes(raw: unknown): DiscordListenerNotes | undefined {
  const notes = asRecord(asRecord(raw)?.listener);
  if (typeof notes?.mentionsBot !== "boolean") return undefined;
  return { mentionsBot: notes.mentionsBot, roomName: stringField(notes, "roomName") ?? null };
}

/**
 * Messages someone wrote: a message, a reply, and an application's answer to a command. Every
 * other type is Discord's own notice (a member joined, a pin, a boost, a thread was started).
 */
const WRITTEN_TYPES = new Set([0, 19, 20, 23]);

/** Public, private and announcement threads. Each is a channel of its own under another. */
const THREAD_TYPES = new Set([10, 11, 12]);

export interface DiscordListenerTiming {
  /**
   * The waits before an event whose processing failed is handed over again. The Gateway sends an
   * event once, so nothing else would. The messages after it in its channel wait for it: handed
   * over out of order, a person's first message would be read before the link code they sent
   * ahead of it, and a reply before what it answers.
   */
  retryDelaysMs: readonly number[];
  /** How long events already received get to be handed over once the connection is told to close. */
  drainMs: number;
  lookupMs: number;
}

const TIMING: DiscordListenerTiming = {
  retryDelaysMs: [2_000, 10_000, 30_000, 60_000],
  drainMs: 5_000,
  lookupMs: 5_000,
};

/** Events held at once, waiting their turn or a new try. Past it, new ones are dropped. */
const MAX_HELD_EVENTS = 1_000;
/** Channels and threads remembered for their name and parent. The oldest are forgotten first. */
const MAX_KNOWN_CHANNELS = 100_000;
const CHANNEL_MAX_BYTES = 64 * 1024;

/** The adapter's handler ignores where an event was posted to; a request needs an address. */
const EVENT_URL = "http://discord-gateway.invalid/event";

class ProcessingFailed extends Error {
  override readonly name = "ProcessingFailed";

  constructor(status: number) {
    super(`Processing the message failed (${status})`);
  }
}

/** The bot's own user, as Discord names it when a session starts. */
interface Bot {
  id: string;
  name: string;
}

interface KnownChannel {
  name: string | null;
  /** The channel a thread is in; null for a channel that is not a thread. */
  parentId: string | null;
}

/**
 * Holds the bot's Gateway connection and hands each message someone wrote to `deliver`, as the
 * object Discord sent with what the adapter and the room hooks need added. Messages of one
 * channel are handed over in the order they arrived; channels never wait for each other.
 */
export function discordListener(options: {
  /** What the adapter compares a mention with. */
  applicationId: string;
  request: DiscordRequest;
  open: OpenDiscordGateway;
  timing?: Partial<DiscordListenerTiming>;
}): NonNullable<MessagingPlatform["listen"]> {
  const { applicationId, request, open } = options;
  const { retryDelaysMs, drainMs, lookupMs } = { ...TIMING, ...options.timing };

  return async (deliver, signal) => {
    /** Ends the waits between tries, so what is held is tried once more and then given up. */
    const draining = new AbortController();
    /** Ends everything: nothing is looked up or handed over after it. */
    const closed = new AbortController();
    let taking = true;
    let bot: Bot | undefined;
    /** The role Discord made for the bot in each server, which people pick in place of the bot. */
    const botRoles = new Map<string, string>();
    const channels = new Map<string, KnownChannel>();
    const lanes = new Map<string, Promise<void>>();
    let held = 0;
    let dropping = false;

    const remember = (value: unknown): KnownChannel | undefined => {
      const channel = asRecord(value);
      if (!channel || !isSnowflake(channel.id)) return undefined;
      const parent = THREAD_TYPES.has(channel.type as number) ? channel.parent_id : null;
      const known = {
        name: stringField(channel, "name") ?? null,
        parentId: isSnowflake(parent) ? parent : null,
      };
      channels.delete(channel.id);
      channels.set(channel.id, known);
      if (channels.size > MAX_KNOWN_CHANNELS) channels.delete(channels.keys().next().value!);
      return known;
    };
    /** A channel the Gateway has not described is asked of the API once and remembered. */
    const channel = async (id: string): Promise<KnownChannel> => {
      const known = channels.get(id);
      if (known) return known;
      const response = await request(`/channels/${id}`, {
        method: "GET",
        timeoutMs: lookupMs,
        signal: closed.signal,
      });
      const fetched = remember(await readBoundedJsonResponse<unknown>(response, CHANNEL_MAX_BYTES));
      if (!fetched) throw new Error("Discord described no channel");
      return fetched;
    };

    /** The message as the adapter reads it. Rejects when its channel cannot be told yet. */
    const describe = async (message: Record<string, unknown>, me: Bot) => {
      const guildId = stringField(message, "guild_id");
      const channelId = message.channel_id as string;
      let thread: { id: string; parent_id: string } | undefined;
      let roomName: string | null = null;
      if (guildId) {
        const { name, parentId } = await channel(channelId);
        roomName = name;
        if (parentId) {
          thread = { id: channelId, parent_id: parentId };
          roomName =
            (await bestEffort("name a discord thread's channel", channel(parentId)))?.name ?? null;
        }
      }
      const mentions = arrayField(message, "mentions");
      const role = guildId ? botRoles.get(guildId) : undefined;
      const mentionsBot =
        mentions.some((user) => asRecord(user)?.id === me.id) ||
        (role !== undefined && arrayField(message, "mention_roles").includes(role));
      const notes: DiscordListenerNotes = { mentionsBot, roomName };
      return {
        ...message,
        content: readableMentions(message, me, role),
        // The adapter knows a mention by the application's id among the people mentioned.
        mentions:
          mentionsBot && !mentions.some((user) => asRecord(user)?.id === applicationId)
            ? [...mentions, { id: applicationId, username: me.name, bot: true }]
            : mentions,
        ...(thread ? { thread } : {}),
        listener: notes,
      };
    };

    const handOver = async (message: Record<string, unknown>, me: Bot) => {
      await retry(
        async () => {
          if (closed.signal.aborted) return;
          const body = JSON.stringify(await describe(message, me));
          if (closed.signal.aborted) return;
          const response = await deliver(
            new Request(EVENT_URL, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
            }),
          );
          if (response.status >= 500) throw new ProcessingFailed(response.status);
          if (!response.ok)
            getLogger().error("discord message refused", { status: response.status });
        },
        {
          attempts: 1 + retryDelaysMs.length,
          delayMs: retryDelaysMs,
          retryable: () => !draining.signal.aborted,
          delay: (ms) => abortableDelay(ms, draining.signal),
        },
      );
    };

    const receive = (message: Record<string, unknown>) => {
      const author = asRecord(message.author);
      const channelId = message.channel_id;
      const me = bot;
      if (!me || !isSnowflake(message.id) || !isSnowflake(channelId)) return;
      if (!isSnowflake(author?.id) || author.id === me.id) return;
      if (!WRITTEN_TYPES.has(message.type as number)) return;
      if (held >= MAX_HELD_EVENTS) {
        if (!dropping) getLogger().error("discord messages dropped: too many are waiting");
        dropping = true;
        return;
      }
      held += 1;
      const lane = (lanes.get(channelId) ?? Promise.resolve())
        .then(() => handOver(message, me))
        .catch((error: unknown) => {
          if (!closed.signal.aborted)
            getLogger().error("discord message was not processed", { error });
        })
        .then(() => {
          held -= 1;
          if (held === 0) dropping = false;
          if (lanes.get(channelId) === lane) lanes.delete(channelId);
        });
      lanes.set(channelId, lane);
    };

    const dispatch = ({ t, d }: DiscordGatewayEvent) => {
      if (!taking) return;
      const data = asRecord(d);
      if (!data) return;
      switch (t) {
        case "READY": {
          const user = asRecord(data.user);
          if (user && isSnowflake(user.id))
            bot = { id: user.id, name: stringField(user, "username") ?? "" };
          return;
        }
        case "GUILD_CREATE": {
          for (const known of [...arrayField(data, "channels"), ...arrayField(data, "threads")])
            remember(known);
          for (const role of arrayField(data, "roles")) rememberBotRole(data.id, role);
          return;
        }
        case "GUILD_DELETE":
          // Also sent with `unavailable` for an outage, after which the server is described anew.
          if (typeof data.id === "string") botRoles.delete(data.id);
          return;
        case "GUILD_ROLE_CREATE":
        case "GUILD_ROLE_UPDATE":
          rememberBotRole(data.guild_id, data.role);
          return;
        case "CHANNEL_CREATE":
        case "CHANNEL_UPDATE":
        case "THREAD_CREATE":
        case "THREAD_UPDATE":
          remember(data);
          return;
        case "THREAD_LIST_SYNC":
          for (const known of arrayField(data, "threads")) remember(known);
          return;
        case "CHANNEL_DELETE":
        case "THREAD_DELETE":
          if (typeof data.id === "string") channels.delete(data.id);
          return;
        case "MESSAGE_CREATE":
          receive(data);
      }
    };
    const rememberBotRole = (guildId: unknown, value: unknown) => {
      const role = asRecord(value);
      if (!bot || typeof guildId !== "string" || !role || !isSnowflake(role.id)) return;
      if (asRecord(role.tags)?.bot_id === bot.id) botRoles.set(guildId, role.id);
    };

    let lost: (error: Error) => void = () => undefined;
    const ended = new Promise<Error | undefined>((resolve) => {
      lost = resolve;
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    let connection: Awaited<ReturnType<OpenDiscordGateway>>;
    try {
      connection = await open({ dispatch, lost: (error) => lost(error) }, signal);
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    getLogger().info("discord gateway ready", { shards: connection.shards });
    const failure = signal.aborted ? undefined : await ended;

    taking = false;
    draining.abort();
    await Promise.all([
      connection.close(),
      bestEffort(
        "hand over the discord messages already received",
        withAbort(Promise.all(lanes.values()), deadlineSignal(drainMs)),
      ),
    ]);
    closed.abort();
    getLogger().info("discord gateway closed", {
      reason: failure ? "lost" : "stopped",
      undelivered: held,
    });
    if (failure) throw failure;
  };
}

/**
 * Discord writes a mention as an id (`<@id>`, `<@&id>` for a role). The people mentioned come
 * with the message, so each is written as `@name`, and the bot's own role as the bot.
 */
function readableMentions(
  message: Record<string, unknown>,
  bot: Bot,
  botRole: string | undefined,
): string {
  const content = typeof message.content === "string" ? message.content : "";
  if (!content.includes("<@")) return content;
  const names = new Map<string, string>();
  for (const mentioned of arrayField(message, "mentions")) {
    const user = asRecord(mentioned);
    if (user && typeof user.id === "string") names.set(user.id, displayName(user, user.member));
  }
  return content.replace(/<@(&|!?)(\d+)>/g, (written, kind: string, id: string) => {
    const name = kind === "&" ? (id === botRole ? bot.name : undefined) : names.get(id);
    return name ? `@${name}` : written;
  });
}

/** The name a person goes by in the server, else everywhere, else their username. */
export function displayName(user: Record<string, unknown>, member: unknown): string {
  return (
    stringField(asRecord(member) ?? {}, "nick") ??
    stringField(user, "global_name") ??
    stringField(user, "username") ??
    ""
  );
}
