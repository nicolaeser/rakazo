import { once } from "node:events";
import type { MessagingInboundEvent } from "@rakazo/adapter-kit";
import { MessagingInboundConnectionError } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { discordApi } from "./discord-api.js";
import type { DiscordGatewayEvent } from "./discord-gateway-socket.js";
import { discordGatewaySocket } from "./discord-gateway-socket.js";
import { mountDiscord } from "./discord-messaging.js";

const BOT = { botToken: "fake-bot-token", applicationId: "100000000000000009" };
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const PERSON = "100000000000000004";

/** Guilds, Guild Messages, Direct Messages and Message Content, as Discord numbers them. */
const INTENTS = 1 + 512 + 4096 + 32768;

/** The first connection also loads the Gateway library and the adapter's SDK. */
const LOADED = { timeout: 15_000 };

/**
 * A Gateway on this machine that speaks Discord's protocol as far as a client needs to hold a
 * session: hello, an answer to each heartbeat, a session for an identify, a resumed one for a
 * resume. The real Gateway library connects to it.
 */
function fakeGateway() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const sockets: WebSocket[] = [];
  /** What clients sent to start or resume a session. */
  const sessions: Array<{ op: number; d: Record<string, unknown> }> = [];
  const closes: number[] = [];
  let sequence = 0;
  const url = () => `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dispatch = (t: string, d: unknown, socket = sockets.at(-1)!) =>
    socket.send(JSON.stringify({ op: 0, t, s: ++sequence, d }));
  const ready = (socket: WebSocket) =>
    dispatch(
      "READY",
      {
        v: 10,
        user: { id: BOT.applicationId, username: "Rakazo", bot: true },
        session_id: "fake-session",
        resume_gateway_url: url(),
        guilds: [],
        application: { id: BOT.applicationId },
      },
      socket,
    );
  const gateway = {
    sockets,
    sessions,
    closes,
    url,
    dispatch,
    ready,
    /** What the Gateway does with an identify; a session by default. */
    onIdentify: ready as (socket: WebSocket) => void,
    /** What the Gateway does with a resume; the session resumed by default. */
    onResume: (socket: WebSocket) => dispatch("RESUMED", {}, socket),
    listening: once(server, "listening"),
    async close() {
      for (const socket of server.clients) socket.terminate();
      server.close();
      await once(server, "close");
    },
  };
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("close", (code) => closes.push(code));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
    socket.on("message", (data) => {
      const payload = JSON.parse(String(data)) as { op: number; d: Record<string, unknown> };
      if (payload.op === 1) return socket.send(JSON.stringify({ op: 11 }));
      sessions.push(payload);
      if (payload.op === 2) gateway.onIdentify(socket);
      if (payload.op === 6) gateway.onResume(socket);
    });
  });
  return gateway;
}

let gateway: ReturnType<typeof fakeGateway>;
let sessionsLeft: { total: number; remaining: number; reset_after: number };
/** Discord's answer to `GET /gateway/bot`, when the test wants another than the usual one. */
let gatewayBot: (() => Response) | undefined;

/** Discord's API: where the Gateway is and what is left of the day's sessions. */
const discord: typeof fetch = async (input) => {
  const { pathname } = new URL(String(input));
  if (pathname !== "/api/v10/gateway/bot") return Response.json({}, { status: 404 });
  return (
    gatewayBot?.() ??
    Response.json({
      url: gateway.url(),
      shards: 1,
      session_start_limit: { ...sessionsLeft, max_concurrency: 1 },
    })
  );
};

beforeEach(async () => {
  gateway = fakeGateway();
  sessionsLeft = { total: 1000, remaining: 1000, reset_after: 0 };
  gatewayBot = undefined;
  await gateway.listening;
});
afterEach(() => gateway.close());

/** The mounted platform's connection, run as the process holding it runs it. */
function connect() {
  const surface = new ChatSdkMessagingSurface([mountDiscord(BOT, discord)]);
  const received: MessagingInboundEvent[] = [];
  surface.onInbound(async (event) => {
    received.push(event);
  });
  const stop = new AbortController();
  const closed = surface.inboundConnections()[0]!.run(stop.signal);
  return { received, stop, closed };
}

const refusal = (closed: Promise<void>) =>
  closed.then(
    () => expect.unreachable("the connection stayed open"),
    (error: unknown) => error as MessagingInboundConnectionError,
  );

describe("the Discord Gateway connection", () => {
  it("asks for exactly the intents the product reads, as the one shard Discord recommends", async () => {
    const { stop, closed } = connect();

    await vi.waitFor(() => expect(gateway.sessions).toHaveLength(1), LOADED);

    expect(gateway.sessions[0]).toMatchObject({
      op: 2,
      d: { token: BOT.botToken, intents: INTENTS, shard: [0, 1] },
    });
    stop.abort();
    await closed;
  });

  it("hands a message it received to the inbound sink as the message of its room", async () => {
    const info = vi.spyOn(getLogger(), "info");
    const { received, stop, closed } = connect();
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith("discord gateway ready", { shards: 1 }),
    );

    gateway.dispatch("GUILD_CREATE", {
      id: GUILD,
      channels: [{ id: CHANNEL, type: 0, name: "releases" }],
      threads: [],
      roles: [],
    });
    gateway.dispatch("MESSAGE_CREATE", {
      id: "100000000000000050",
      type: 0,
      channel_id: CHANNEL,
      guild_id: GUILD,
      content: `<@${BOT.applicationId}> ship it?`,
      author: { id: PERSON, username: "ada", global_name: "Ada" },
      member: { nick: "Ada L." },
      mentions: [{ id: BOT.applicationId, username: "Rakazo", bot: true }],
      mention_roles: [],
      attachments: [],
      timestamp: "2026-01-01T00:00:00.000Z",
    });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({
      type: "message",
      provider: "discord",
      handle: "100000000000000050",
      threadId: `discord:${GUILD}:${CHANNEL}`,
      isDirect: false,
      from: PERSON,
      fromLabel: "Ada L.",
      channelName: "releases",
      content: "@Rakazo ship it?",
      mentionsBot: true,
      workspaceId: GUILD,
      conversationKey: CHANNEL,
      replyThreadId: null,
      kind: "mention",
    });
    stop.abort();
    await closed;
  });

  it("closes its socket and resolves once it is told to stop", async () => {
    const info = vi.spyOn(getLogger(), "info");
    const { stop, closed } = connect();
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith("discord gateway ready", { shards: 1 }),
    );

    stop.abort();

    await expect(closed).resolves.toBeUndefined();
    await vi.waitFor(() => expect(gateway.closes).toEqual([1000]));
    expect(info).toHaveBeenCalledWith("discord gateway closed", {
      reason: "stopped",
      undelivered: 0,
    });
  });

  it.each([
    [4014, /Message Content intent.*Discord Developer Portal/],
    [4004, /Discord rejected the bot token/],
  ])(
    "tells the operator what to change when Discord closes the socket with %i, and waits the longest before trying again",
    async (code, message) => {
      gateway.onIdentify = (socket) => socket.close(code, "refused");

      const error = await refusal(connect().closed);

      expect(error).toBeInstanceOf(MessagingInboundConnectionError);
      expect(error.message).toMatch(message);
      expect(error.message).not.toContain(BOT.botToken);
      expect(error.retryAfterMs).toBe(5 * 60_000);
      expect(gateway.sockets).toHaveLength(1);
    },
  );

  it("names the bot token when Discord's API already refuses it, and opens no socket", async () => {
    gatewayBot = () => Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 });

    const error = await refusal(connect().closed);

    expect(error.message).toMatch(/Discord rejected the bot token/);
    expect(error.retryAfterMs).toBe(5 * 60_000);
    expect(gateway.sockets).toEqual([]);
  });

  it("opens no socket while fewer than a tenth of the day's sessions and one for the shard are left", async () => {
    sessionsLeft = { total: 1000, remaining: 100, reset_after: 3_600_000 };

    const error = await refusal(connect().closed);

    expect(error).toBeInstanceOf(MessagingInboundConnectionError);
    expect(error.retryAfterMs).toBe(3_600_000);
    expect(gateway.sockets).toEqual([]);
  });

  it("resumes its session after the socket is lost, without starting a new one", async () => {
    const { stop, closed } = connect();
    await vi.waitFor(() => expect(gateway.sessions).toHaveLength(1));

    gateway.sockets[0]!.close(4000, "unknown error");

    await vi.waitFor(() => expect(gateway.sessions).toHaveLength(2), { timeout: 5_000 });
    expect(gateway.sessions[1]).toMatchObject({
      op: 6,
      d: { token: BOT.botToken, session_id: "fake-session" },
    });
    stop.abort();
    await closed;
  });
});

describe("the Discord Gateway socket", () => {
  const request = discordApi(BOT.botToken, discord);
  const events = () => {
    const dispatched: DiscordGatewayEvent[] = [];
    const lost: Error[] = [];
    return {
      dispatched,
      lost,
      handlers: {
        dispatch: (event: DiscordGatewayEvent) => void dispatched.push(event),
        lost: (error: Error) => void lost.push(error),
      },
    };
  };

  it("closes a connection whose sessions Discord keeps ending once the library has started as many as it may, and opens none within the hour", async () => {
    const open = discordGatewaySocket(BOT.botToken, request, {
      restartsPerShard: 1,
      identifyEveryMs: 0,
    });
    const { lost, handlers } = events();
    const connection = await open(handlers, new AbortController().signal);
    const identifies = () => gateway.sessions.filter(({ op }) => op === 2);

    // Discord ends the session for good: the library may start one more, and does.
    gateway.sockets[0]!.send(JSON.stringify({ op: 9, d: false }));
    await vi.waitFor(() => expect(identifies()).toHaveLength(2), { timeout: 5_000 });
    gateway.sockets[1]!.send(JSON.stringify({ op: 9, d: false }));

    await vi.waitFor(() => expect(lost).toHaveLength(1), { timeout: 5_000 });
    expect(lost[0]).toBeInstanceOf(MessagingInboundConnectionError);
    const { retryAfterMs } = lost[0] as MessagingInboundConnectionError;
    expect(retryAfterMs).toBeGreaterThan(59 * 60_000);
    expect(retryAfterMs).toBeLessThanOrEqual(60 * 60_000);
    await connection.close();
    await expect(open(handlers, new AbortController().signal)).rejects.toMatchObject({
      name: "MessagingInboundConnectionError",
    });
    expect(identifies()).toHaveLength(2);
  });

  it("gives up a shard that is not ready again in time", async () => {
    const open = discordGatewaySocket(BOT.botToken, request, {
      recoveryMs: 1_000,
      recoveryPerShardMs: 0,
    });
    const { lost, handlers } = events();
    const connection = await open(handlers, new AbortController().signal);
    gateway.onResume = () => undefined;

    gateway.sockets[0]!.terminate();

    await vi.waitFor(() => expect(lost).toHaveLength(1), { timeout: 5_000 });
    expect(lost[0]?.message).toBe("The Discord Gateway did not become ready in time");
    await connection.close();
  });

  it("connects a lost shard no more once its connection has ended", async () => {
    const info = vi.spyOn(getLogger(), "info");
    const debug = vi.spyOn(getLogger(), "debug");
    const open = discordGatewaySocket(BOT.botToken, request);
    const connection = await open(events().handlers, new AbortController().signal);

    gateway.sockets[0]!.terminate();
    // The library reconnects half a second after it saw its socket close.
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith("discord gateway socket closed", {
        shard: 0,
        code: expect.any(Number),
      }),
    );
    await connection.close();

    await vi.waitFor(
      () => expect(debug).toHaveBeenCalledWith("discord gateway shard kept closed", { shard: 0 }),
      { timeout: 5_000 },
    );
    expect(gateway.sockets).toHaveLength(1);
  });
});
