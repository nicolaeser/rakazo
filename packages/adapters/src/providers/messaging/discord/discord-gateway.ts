import {
  abortableDelay,
  deadlineSignal,
  isRetryableError,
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
import { DiscordApiError } from "./discord-api.js";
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
  /**
   * How long one message may take to be processed. Past it, the message is given up and its
   * channel moves on. It is not handed over again: processing it goes on, and would run twice.
   */
  deliverMs: number;
}

const TIMING: DiscordListenerTiming = {
  retryDelaysMs: [2_000, 10_000, 30_000, 60_000],
  drainMs: 5_000,
  lookupMs: 5_000,
  deliverMs: 60_000,
};

/**
 * Messages held at once, waiting their turn or a new try: by one server or one person's direct
 * conversation, and by the whole process. Past either, new ones are dropped, since the Gateway
 * sends a message once. A held message takes about 1 KB, and 25 KB for the largest Discord
 * delivers, so the process holds about 4 MB as messages usually are and 100 MB at worst. Someone
 * who backs up one server, or one conversation, fills only its share: every other server's
 * messages and every other person's direct messages still arrive. Dropping those takes twenty
 * servers or conversations backed up at once, each a server the bot was added to or an account
 * that shares one with it, and lasts only as long as the flood does.
 */
export const MAX_HELD_PER_SOURCE = 200;
export const MAX_HELD_EVENTS = 4_000;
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

class ProcessingOverdue extends Error {
  override readonly name = "ProcessingOverdue";

  constructor(ms: number) {
    super(`Processing the message took longer than ${ms} ms`);
  }
}

/** Discord will not describe the channel a message is in, and asking again cannot change it. */
class ChannelRefused extends Error {
  override readonly name = "ChannelRefused";

  constructor(
    readonly status: number | undefined,
    readonly code: number | undefined,
  ) {
    super("Discord refused to describe the channel");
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
 * channel are handed over in the order they arrived; channels never wait for each other. Each
 * server the bot leaves or is removed from goes to `workspaceRemoved`.
 */
export function discordListener(options: {
  /** What the adapter compares a mention with. */
  applicationId: string;
  request: DiscordRequest;
  open: OpenDiscordGateway;
  /** Run once in the process, best effort, after its first connection is open. */
  onceOpen?: () => Promise<void>;
  timing?: Partial<DiscordListenerTiming>;
}): NonNullable<MessagingPlatform["listen"]> {
  const { applicationId, request, open } = options;
  const { retryDelaysMs, drainMs, lookupMs, deliverMs } = { ...TIMING, ...options.timing };
  let onceOpen = options.onceOpen;

  return async (deliver, signal, workspaceRemoved) => {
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
    /** What each server, or each direct conversation, holds; gone once it holds nothing. */
    const shares = new Map<string, { held: number; dropping: boolean }>();
    /** Messages counted as they arrive, so a refusal can name the ones that came before it. */
    let arrivals = 0;
    /** A channel Discord refused to describe, with the last message that had arrived by then. */
    const refused = new Map<string, number>();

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
      let response: Response;
      try {
        response = await request(`/channels/${id}`, {
          method: "GET",
          timeoutMs: lookupMs,
          signal: closed.signal,
        });
      } catch (error) {
        // Deleted, or out of the bot's sight: answered the same for every message in it.
        if (error instanceof DiscordApiError && !isRetryableError(error))
          throw new ChannelRefused(error.status, error.code);
        throw error;
      }
      const fetched = remember(await readBoundedJsonResponse<unknown>(response, CHANNEL_MAX_BYTES));
      if (!fetched) throw new ChannelRefused(response.status, undefined);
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

    const tries = {
      attempts: 1 + retryDelaysMs.length,
      delayMs: retryDelaysMs,
      delay: (ms: number) => abortableDelay(ms, draining.signal),
    };

    const handOver = async (message: Record<string, unknown>, me: Bot) => {
      await retry(
        async () => {
          if (closed.signal.aborted) return;
          const body = JSON.stringify(await describe(message, me));
          if (closed.signal.aborted) return;
          const due = deadlineSignal(deliverMs);
          const delivered = deliver(
            new Request(EVENT_URL, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
            }),
          );
          const response = await withAbort(delivered, due).catch((error: unknown) => {
            throw due.aborted ? new ProcessingOverdue(deliverMs) : error;
          });
          if (response.status >= 500) throw new ProcessingFailed(response.status);
          if (!response.ok)
            getLogger().error("discord message refused", { status: response.status });
        },
        {
          ...tries,
          retryable: (error) =>
            !draining.signal.aborted &&
            !(error instanceof ChannelRefused) &&
            !(error instanceof ProcessingOverdue),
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
      const serverId = stringField(message, "guild_id");
      const source = serverId ?? channelId;
      const share = shares.get(source) ?? { held: 0, dropping: false };
      if (share.held >= MAX_HELD_PER_SOURCE) {
        if (!share.dropping)
          getLogger().error(
            serverId
              ? "discord messages dropped: too many from one server are waiting"
              : "discord messages dropped: too many from one direct conversation are waiting",
            serverId ? { server: serverId } : {},
          );
        share.dropping = true;
        return;
      }
      if (held >= MAX_HELD_EVENTS) {
        if (!dropping) getLogger().error("discord messages dropped: too many are waiting");
        dropping = true;
        return;
      }
      shares.set(source, share);
      share.held += 1;
      held += 1;
      arrivals += 1;
      const arrived = arrivals;
      const lane = (lanes.get(channelId) ?? Promise.resolve())
        .then(() => {
          // Discord refused its channel after it arrived, and would refuse it again.
          if (arrived <= (refused.get(channelId) ?? 0)) return;
          return handOver(message, me);
        })
        .catch((error: unknown) => {
          if (closed.signal.aborted) return;
          if (error instanceof ChannelRefused) {
            refused.set(channelId, arrivals);
            getLogger().warn(
              "discord messages dropped: Discord refused to describe their channel",
              {
                status: error.status,
                code: error.code,
              },
            );
            return;
          }
          getLogger().error("discord message was not processed", { error });
        })
        .then(() => {
          held -= 1;
          if (held === 0) dropping = false;
          share.held -= 1;
          if (share.held === 0) shares.delete(source);
          if (lanes.get(channelId) !== lane) return;
          lanes.delete(channelId);
          refused.delete(channelId);
        });
      lanes.set(channelId, lane);
    };

    /** Removals still being passed on, each settling by itself. */
    const removals = new Set<Promise<void>>();
    const removedFrom = (serverId: string) => {
      const removal = retry(
        async () => {
          if (!closed.signal.aborted) await workspaceRemoved(serverId);
        },
        { ...tries, retryable: () => !draining.signal.aborted },
      )
        .catch((error: unknown) => {
          if (!closed.signal.aborted)
            getLogger().error("discord server removal was not processed", { error });
        })
        .then(() => {
          removals.delete(removal);
        });
      removals.add(removal);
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
          if (!isSnowflake(data.id)) return;
          botRoles.delete(data.id);
          // With `unavailable`, an outage, after which the server is described anew. Without it,
          // the bot left the server or was removed from it.
          if (data.unavailable !== true) removedFrom(data.id);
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

    /** What ended the connection by itself; `wake` ends the wait for it. */
    let lost: Error | undefined;
    let wake: () => void = () => undefined;
    let connection: Awaited<ReturnType<OpenDiscordGateway>>;
    try {
      connection = await open(
        {
          dispatch,
          lost: (error) => {
            lost ??= error;
            wake();
          },
        },
        signal,
      );
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    getLogger().info("discord gateway ready", { shards: connection.shards });
    if (onceOpen) void bestEffort("check the discord application's settings", onceOpen());
    onceOpen = undefined;
    if (!lost && !signal.aborted) {
      // The holder's signal outlives this connection, so nothing of it stays on the signal.
      await new Promise<void>((resolve) => {
        wake = () => resolve();
        signal.addEventListener("abort", wake, { once: true });
      });
      signal.removeEventListener("abort", wake);
    }
    const failure = signal.aborted ? undefined : lost;

    taking = false;
    draining.abort();
    await Promise.all([
      connection.close(),
      bestEffort(
        "hand over the discord messages already received",
        withAbort(Promise.all([...lanes.values(), ...removals]), deadlineSignal(drainMs)),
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
