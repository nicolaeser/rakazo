import type { SessionInfo } from "@discordjs/ws";
import { MessagingInboundConnectionError } from "@rakazo/adapter-kit";
import {
  abortableDelay,
  deadlineSignal,
  MAX_RETRY_AFTER_MS,
  readBoundedJsonResponse,
  withAbort,
} from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { DiscordRequest } from "./discord-api.js";
import { DiscordApiError } from "./discord-api.js";

/** One event as Discord sent it: its name and its data. */
export interface DiscordGatewayEvent {
  t: string;
  d: unknown;
}

export interface DiscordGatewayEvents {
  /** Each event, in the order its shard received it. */
  dispatch(event: DiscordGatewayEvent): void;
  /** The connection ended by itself and does not come back. Called once at most. */
  lost(error: Error): void;
}

export interface DiscordGatewayConnection {
  shards: number;
  /** Closes every socket. Nothing is dispatched after the call. */
  close(): Promise<void>;
}

/**
 * Opens the bot's Gateway connection and resolves once every shard's session is ready. Rejects
 * when it cannot be opened, or when `signal` aborts first.
 */
export type OpenDiscordGateway = (
  events: DiscordGatewayEvents,
  signal: AbortSignal,
) => Promise<DiscordGatewayConnection>;

/**
 * Servers and their channels, messages in servers, messages in direct messages, and what a
 * message says. The last is privileged: it is switched on for the application in Discord's
 * Developer Portal, and without it Discord closes the socket (4014).
 */
const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

/** Closes that opening the connection again cannot fix: an operator has to change something. */
const FATAL_CLOSES: Record<number, string> = {
  4004: "Discord rejected the bot token. Check DISCORD_BOT_TOKEN.",
  4010: "Discord rejected the Gateway shard it was asked for.",
  4011: "Discord requires more Gateway shards than were opened.",
  4012: "Discord no longer accepts the Gateway version this build speaks. Update Rakazo.",
  4013: "Discord rejected the Gateway intents this build asks for. Update Rakazo.",
  4014: "Discord refused the Message Content intent. Enable it for the application under Bot, Privileged Gateway Intents, in the Discord Developer Portal.",
};

/**
 * Discord allows a bot 1,000 new sessions a day across its shards and resets the token of one
 * that exceeds it. A resumed session is not a new one. Three things keep far below that:
 *
 * - No connection is opened unless Discord's own count leaves every shard its session and a
 *   reserve besides: a tenth of the day's allowance, and never less than the sessions the
 *   connection may start by itself afterwards. A refusal costs nothing, and whatever spent the
 *   allowance (this deployment, or another process using the same token), it stops here at nine
 *   tenths.
 * - The process that holds the connection opens it under 330 times a day at worst, a session a
 *   shard each time.
 * - The Gateway library starts a session anew by itself whenever Discord will not resume a lost
 *   one, half a second after the loss, for as long as Discord keeps refusing. Each is counted
 *   before it is asked for, across connections: after three a shard within an hour the connection
 *   is closed, and none is opened until the oldest is an hour old. That is 72 a day at most.
 *
 * One shard: under 330 + 72 = 402 sessions a day, whatever fails.
 */
export interface DiscordGatewayLimits {
  /** The share of the day's sessions never spent. */
  reserveShare: number;
  /** Sessions the library may start by itself, for each shard, within `restartWindowMs`. */
  restartsPerShard: number;
  restartWindowMs: number;
  /** Discord takes one new session every five seconds from the shards that share a start bucket. */
  identifyEveryMs: number;
  /** How long a shard may take to be ready, at the start and after it lost its socket. */
  recoveryMs: number;
  /** Added to it for each shard, which wait for one another to start. */
  recoveryPerShardMs: number;
  /** How long the sockets get to close. */
  closeMs: number;
}

const LIMITS: DiscordGatewayLimits = {
  reserveShare: 0.1,
  restartsPerShard: 3,
  restartWindowMs: 60 * 60_000,
  identifyEveryMs: 5_500,
  recoveryMs: 60_000,
  recoveryPerShardMs: 6_000,
  closeMs: 3_000,
};

const GATEWAY_INFO_MAX_BYTES = 16 * 1024;

interface GatewayInfo {
  url: string;
  shards: number;
  session_start_limit: {
    total: number;
    remaining: number;
    reset_after: number;
    max_concurrency: number;
  };
}

/** The Gateway over its WebSocket, through the library discord.js itself connects with. */
export function discordGatewaySocket(
  botToken: string,
  request: DiscordRequest,
  limits: Partial<DiscordGatewayLimits> = {},
): OpenDiscordGateway {
  const {
    reserveShare,
    restartsPerShard,
    restartWindowMs,
    identifyEveryMs,
    recoveryMs,
    recoveryPerShardMs,
    closeMs,
  } = { ...LIMITS, ...limits };
  /** When the library started each session by itself; kept for every connection of the bot. */
  const restarts: number[] = [];
  /** The wait until the library may start one more, or 0 when it may now. */
  const restartWaitMs = (shards: number) => {
    const now = Date.now();
    while (restarts.length > 0 && restarts[0]! <= now - restartWindowMs) restarts.shift();
    return restarts.length >= restartsPerShard * shards ? restarts[0]! + restartWindowMs - now : 0;
  };
  /** When each start bucket takes its next session: Discord counts across connections too. */
  const freeAt = new Map<number, number>();

  return async (events, signal) => {
    const { WebSocketManager, WebSocketShardEvents } = await import("@discordjs/ws");
    let ended: Error | undefined;
    let onEnd: (error: Error) => void = () => undefined;
    const sessions = new Map<number, SessionInfo>();
    const manager = new WebSocketManager({
      token: botToken,
      intents: DISCORD_GATEWAY_INTENTS,
      // The library asks only this of its HTTP client, so it goes through ours, which is bounded.
      rest: { get: () => gatewayInfo(request, signal) } as never,
      // The library connects a shard again half a second after it lost its socket, and closing
      // it during that wait does not stop it. It asks for its session first: once this
      // connection has ended it gets no answer, so it opens nothing.
      retrieveSessionInfo: (shardId) => {
        if (!ended) return sessions.get(shardId) ?? null;
        getLogger().debug("discord gateway shard kept closed", { shard: shardId });
        return new Promise<never>(() => undefined);
      },
      updateSessionInfo: (shardId, session) => {
        if (session) sessions.set(shardId, session);
        else sessions.delete(shardId);
      },
      // The library asks before every session it starts, which is where they are counted.
      buildIdentifyThrottler: () => ({ waitForIdentify }),
    });
    const info = (await manager.fetchGatewayInformation()) as GatewayInfo;
    const shards = info.shards;
    const { total, remaining, reset_after: resetAfterMs } = info.session_start_limit;
    const reserve = Math.max(Math.ceil(total * reserveShare), restartsPerShard * shards);
    if (remaining < shards + reserve) {
      throw new MessagingInboundConnectionError(
        `Discord allows this bot ${remaining} more Gateway sessions of ${total} for now, and ${reserve} are kept in reserve`,
        { retryAfterMs: resetAfterMs },
      );
    }
    const waitMs = restartWaitMs(shards);
    if (waitMs > 0) throw tooManyRestarts(waitMs);

    const started = new Set<number>();
    const buckets = Math.max(1, info.session_start_limit.max_concurrency);
    const turns = new Map<number, Promise<void>>();
    /** Resolves when the shard may start a session. `shardClosed` aborts when its socket closes. */
    async function waitForIdentify(shardId: number, shardClosed: AbortSignal): Promise<void> {
      if (started.has(shardId)) {
        const wait = restartWaitMs(shards);
        if (wait > 0) end(tooManyRestarts(wait));
        else restarts.push(Date.now());
      }
      started.add(shardId);
      const bucket = shardId % buckets;
      const turn = (turns.get(bucket) ?? Promise.resolve()).then(async () => {
        const free = (freeAt.get(bucket) ?? 0) - Date.now();
        if (free > 0) await abortableDelay(free, shardClosed);
        if (!shardClosed.aborted && !ended) freeAt.set(bucket, Date.now() + identifyEveryMs);
      });
      turns.set(bucket, turn);
      await turn;
      // No session is started for a connection that has ended: the shard waits to be closed.
      if (ended) await withAbort(new Promise<never>(() => undefined), shardClosed);
      shardClosed.throwIfAborted();
    }

    const overdue = new Map<number, ReturnType<typeof setTimeout>>();
    const end = (error: Error) => {
      if (ended) return;
      ended = error;
      for (const timer of overdue.values()) clearTimeout(timer);
      onEnd(error);
    };
    /** A shard that is not ready in time ends the connection, so it is opened again with a wait. */
    const expectReady = (shardId: number) => {
      if (ended || overdue.has(shardId)) return;
      const timer = setTimeout(
        () => end(new Error("The Discord Gateway did not become ready in time")),
        recoveryMs + recoveryPerShardMs * shards,
      );
      timer.unref();
      overdue.set(shardId, timer);
    };
    manager.on(WebSocketShardEvents.Dispatch, ({ data, shardId }) => {
      if (ended) return;
      const event = data as DiscordGatewayEvent;
      if (event.t === "READY" || event.t === "RESUMED") {
        clearTimeout(overdue.get(shardId));
        overdue.delete(shardId);
      }
      events.dispatch(event);
    });
    manager.on(WebSocketShardEvents.Closed, ({ code, shardId }) => {
      if (!ended) getLogger().info("discord gateway socket closed", { shard: shardId, code });
      const fatal = FATAL_CLOSES[code];
      if (fatal)
        end(new MessagingInboundConnectionError(fatal, { retryAfterMs: MAX_RETRY_AFTER_MS }));
      else expectReady(shardId);
    });
    manager.on(WebSocketShardEvents.Error, ({ error }) => {
      // A fatal close is reported by its code, and the library adds an error of its own to it.
      if (!ended) getLogger().warn("discord gateway socket error", { reason: error.message });
    });
    let closing = false;
    const close = async () => {
      closing = true;
      end(new Error("The Discord Gateway connection was closed"));
      await bestEffort(
        "close the discord gateway",
        withAbort(Promise.resolve(manager.destroy({ code: 1000 })), deadlineSignal(closeMs)),
      );
    };
    const onAbort = () => end(new Error("The Discord Gateway connection was stopped"));

    const failure = await new Promise<Error | undefined>((resolve) => {
      onEnd = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      for (let shardId = 0; shardId < shards; shardId += 1) expectReady(shardId);
      // The library keeps connecting after its first attempt failed, so that failure ends it here.
      manager.connect().then(() => resolve(undefined), resolve);
    });
    signal.removeEventListener("abort", onAbort);
    const cause = ended ?? failure;
    if (cause) {
      await close();
      throw cause;
    }
    onEnd = (error) => {
      if (!closing) events.lost(error);
    };
    return { shards, close };
  };
}

function tooManyRestarts(waitMs: number): MessagingInboundConnectionError {
  return new MessagingInboundConnectionError(
    "Discord keeps ending the Gateway session, so the connection stays closed for a while to spare the bot's daily sessions",
    { retryAfterMs: waitMs },
  );
}

/** `GET /gateway/bot`: where to connect, how many shards, and the sessions left for the day. */
async function gatewayInfo(request: DiscordRequest, signal: AbortSignal): Promise<GatewayInfo> {
  try {
    const response = await request("/gateway/bot", { method: "GET", signal });
    return await readBoundedJsonResponse<GatewayInfo>(response, GATEWAY_INFO_MAX_BYTES);
  } catch (error) {
    if (error instanceof DiscordApiError && error.status === 401) {
      throw new MessagingInboundConnectionError(FATAL_CLOSES[4004]!, {
        retryAfterMs: MAX_RETRY_AFTER_MS,
        cause: error,
      });
    }
    throw error;
  }
}
