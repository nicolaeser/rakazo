import { getEventListeners } from "node:events";
import type { AdapterContext, MessagingInboundMessage } from "@rakazo/adapter-kit";
import { deferred, flush } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { discordApi } from "./discord-api.js";
import type { DiscordListenerTiming } from "./discord-gateway.js";
import { discordListener, MAX_HELD_EVENTS, MAX_HELD_PER_SOURCE } from "./discord-gateway.js";
import type { DiscordGatewayEvents, OpenDiscordGateway } from "./discord-gateway-socket.js";
import { mountDiscord } from "./discord-messaging.js";

const BOT = { botToken: "fake-bot-token", applicationId: "100000000000000009" };
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const THREAD = "100000000000000003";
const PERSON = "100000000000000004";
const DIRECT = "100000000000000005";
const BOT_ROLE = "100000000000000006";
const OTHER_CHANNEL = "100000000000000007";
const COLLEAGUE = "100000000000000008";
const BOT_USER = "100000000000000010";
const OTHER_GUILD = "100000000000000011";
const OTHER_GUILD_CHANNEL = "100000000000000012";
const DELETED_CHANNEL = "100000000000000013";

let lastId = 100000000000001000n;
const nextId = () => String(++lastId);

type Fields = Record<string, unknown>;

/** A message as the Gateway sends it. */
const message = (fields: Fields = {}) => ({
  id: nextId(),
  type: 0,
  channel_id: CHANNEL,
  guild_id: GUILD,
  content: "hello",
  author: { id: PERSON, username: "ada", global_name: "Ada" },
  mentions: [] as Fields[],
  mention_roles: [] as string[],
  attachments: [] as Fields[],
  timestamp: "2026-01-01T00:00:00.000Z",
  ...fields,
});
const me = { id: BOT.applicationId, username: "Rakazo", bot: true };

/** The paths asked of Discord's API. */
let requests: string[];
let channelMessages: Fields[];
const discord: typeof fetch = async (input, init) => {
  const { pathname } = new URL(String(input));
  const path = pathname.slice("/api/v10".length);
  requests.push(`${init?.method ?? "GET"} ${path}`);
  if (path === `/channels/${THREAD}`)
    return Response.json({ id: THREAD, type: 11, parent_id: CHANNEL, name: "release notes" });
  if (path === `/channels/${CHANNEL}`)
    return Response.json({ id: CHANNEL, type: 0, name: "releases" });
  if (path === `/channels/${THREAD}/messages`) return Response.json(channelMessages);
  return Response.json({ message: "Unknown", code: 0 }, { status: 404 });
};

/** A Gateway that says what the test dispatches, in place of the socket. */
function fakeGateway() {
  const opened = deferred<DiscordGatewayEvents>();
  const close = vi.fn(async () => undefined);
  const open: OpenDiscordGateway = async (events) => {
    opened.resolve(events);
    return { shards: 1, close };
  };
  return { open, opened: opened.promise, close };
}

/** The session starts: Discord names the bot, then describes the server it is in. */
function startSession(events: DiscordGatewayEvents, user: Fields = me) {
  events.dispatch({ t: "READY", d: { user } });
  events.dispatch({
    t: "GUILD_CREATE",
    d: {
      id: GUILD,
      channels: [
        { id: CHANNEL, type: 0, name: "releases" },
        { id: OTHER_CHANNEL, type: 0, name: "lounge" },
      ],
      threads: [],
      roles: [
        { id: GUILD, name: "@everyone" },
        { id: BOT_ROLE, name: "Rakazo", managed: true, tags: { bot_id: BOT.applicationId } },
      ],
    },
  });
}

const stops: AbortController[] = [];
beforeEach(() => {
  requests = [];
  channelMessages = [];
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop.abort();
});

/** The mounted platform with its SDK, receiving what the test dispatches. */
async function receiving(timing?: Partial<DiscordListenerTiming>) {
  const gateway = fakeGateway();
  const surface = new ChatSdkMessagingSurface([
    mountDiscord(BOT, discord, { open: gateway.open, ...(timing ? { timing } : {}) }),
  ]);
  const received: MessagingInboundMessage[] = [];
  const sink = vi.fn(async (event: MessagingInboundMessage) => {
    received.push(event);
  });
  surface.onInbound(sink as never);
  const stop = new AbortController();
  stops.push(stop);
  const closed = surface.inboundConnections()[0]!.run(stop.signal);
  const events = await gateway.opened;
  startSession(events);
  const receive = async (sent: Fields, count = received.length + 1) => {
    events.dispatch({ t: "MESSAGE_CREATE", d: sent });
    await vi.waitFor(() => expect(received).toHaveLength(count));
    return received.at(-1)!;
  };
  return { surface, events, received, sink, receive, stop, closed };
}

describe("a Discord message as it reaches the inbound sink", () => {
  it("keeps a mention in a channel in the channel: no thread is started and Discord is asked nothing", async () => {
    const { receive } = await receiving();

    const event = await receive(message({ content: `<@${me.id}> ship it?`, mentions: [me] }));

    expect(event).toMatchObject({
      threadId: `discord:${GUILD}:${CHANNEL}`,
      replyThreadId: null,
      kind: "mention",
    });
    expect(requests).toEqual([]);
  });

  it("files a message in a thread under the thread's channel, to be answered in the thread", async () => {
    const { events, receive } = await receiving();
    events.dispatch({
      t: "THREAD_CREATE",
      d: { id: THREAD, type: 11, parent_id: CHANNEL, name: "release notes", guild_id: GUILD },
    });

    const event = await receive(message({ channel_id: THREAD }));

    expect(event).toMatchObject({
      threadId: `discord:${GUILD}:${CHANNEL}`,
      workspaceId: GUILD,
      conversationKey: CHANNEL,
      replyThreadId: THREAD,
      channelName: "releases",
      kind: "ambient",
    });
    expect(requests).toEqual([]);
  });

  it("asks Discord once about a thread the Gateway has not described", async () => {
    const { receive } = await receiving();

    await receive(message({ channel_id: THREAD }));
    const second = await receive(message({ channel_id: THREAD }));

    expect(second).toMatchObject({ conversationKey: CHANNEL, replyThreadId: THREAD });
    expect(requests).toEqual([`GET /channels/${THREAD}`]);
  });

  it("counts a mention of the role Discord made for the bot as a mention of the bot, and reads it as one", async () => {
    const { receive } = await receiving();

    const event = await receive(
      message({ content: `<@&${BOT_ROLE}> ship it?`, mention_roles: [BOT_ROLE] }),
    );

    expect(event).toMatchObject({
      kind: "mention",
      mentionsBot: true,
      content: "@Rakazo ship it?",
    });
  });

  it("does not count a mention of everyone, or of another role, as a mention of the bot", async () => {
    const { receive } = await receiving();

    const event = await receive(
      message({
        content: `@everyone <@&${COLLEAGUE}> ship it?`,
        mention_everyone: true,
        mention_roles: [COLLEAGUE],
      }),
    );

    expect(event).toMatchObject({ kind: "ambient", mentionsBot: false });
  });

  it("writes the people a message mentions by the names they go by in the server", async () => {
    const { receive } = await receiving();

    const event = await receive(
      message({
        content: `<@${COLLEAGUE}> can you review?`,
        mentions: [
          { id: COLLEAGUE, username: "grace", global_name: "Grace H.", member: { nick: "Grace" } },
        ],
      }),
    );

    expect(event).toMatchObject({ kind: "ambient", content: "@Grace can you review?" });
  });

  it("names the sender as the server does, before their own display name", async () => {
    const { receive } = await receiving();

    const event = await receive(message({ member: { nick: "Ada L." } }));

    expect(event.fromLabel).toBe("Ada L.");
  });

  it.each([
    ["another bot", { author: { id: COLLEAGUE, username: "deploys", bot: true } }],
    ["a webhook", { webhook_id: "100000000000000090" }],
  ])("marks a message %s posted as written by a bot", async (_sender, fields) => {
    const { receive } = await receiving();

    const event = await receive(message(fields));

    expect(event.senderIsBot).toBe(true);
  });

  it("takes a direct message as one person's conversation, of no server", async () => {
    const { receive } = await receiving();
    const { guild_id: _none, ...direct } = message({ channel_id: DIRECT, content: "hi" });

    const event = await receive(direct);

    expect(event).toMatchObject({
      threadId: `discord:@me:${DIRECT}`,
      isDirect: true,
      from: PERSON,
      fromLabel: "Ada",
      content: "hi",
    });
    expect(event.workspaceId).toBeUndefined();
    expect(event.kind).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("passes on a file with the size Discord gives for it, before anything is downloaded", async () => {
    const { receive } = await receiving();

    const event = await receive(
      message({
        content: "",
        flags: 1 << 13,
        attachments: [
          {
            id: "100000000000000091",
            filename: "voice-message.ogg",
            content_type: "audio/ogg",
            size: 48_211,
            url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
          },
        ],
      }),
    );

    expect(event.attachments).toEqual([
      {
        name: "voice-message.ogg",
        mimeType: "audio/ogg",
        size: 48_211,
        fetch: expect.any(Function),
      },
    ]);
  });

  it("leaves out Discord's own notices and what the bot itself posted", async () => {
    const { events, receive, received } = await receiving();

    events.dispatch({ t: "MESSAGE_CREATE", d: message({ type: 7, content: "" }) });
    events.dispatch({ t: "MESSAGE_CREATE", d: message({ author: me }) });
    const reply = message({ type: 19, content: "agreed" });
    await receive(reply, 1);

    expect(received.map(({ handle }) => handle)).toEqual([reply.id]);
  });

  it("reads a thread's earlier messages as that thread's, whoever wrote them", async () => {
    const { surface } = await receiving();
    const asked = nextId();
    // As the API lists them: newest first, and without the server they are in.
    channelMessages = [
      { ...message({ id: asked, channel_id: THREAD }), guild_id: undefined },
      {
        ...message({ channel_id: THREAD, content: "deployed", webhook_id: "100000000000000090" }),
        guild_id: undefined,
      },
    ];
    const context: AdapterContext = {
      operationId: "op-test",
      traceId: "trace-test",
      spaceId: "",
      userId: "",
      signal: new AbortController().signal,
    };

    const history = await surface.fetchThreadHistory(
      `discord:${GUILD}:${CHANNEL}:${THREAD}`,
      { before: asked, limit: 10 },
      context,
    );

    expect(history).toMatchObject([
      {
        threadId: `discord:${GUILD}:${CHANNEL}`,
        workspaceId: GUILD,
        conversationKey: CHANNEL,
        replyThreadId: THREAD,
        content: "deployed",
        senderIsBot: true,
      },
    ]);
  });

  it("hands a message over again when processing it failed, and it arrives once", async () => {
    const { sink, receive } = await receiving({ retryDelaysMs: [1] });
    sink.mockRejectedValueOnce(new Error("database unavailable"));
    const sent = message();

    const event = await receive(sent);

    expect(event.handle).toBe(sent.id);
    expect(sink).toHaveBeenCalledTimes(2);
  });
});

describe("the Discord mount's setup check", () => {
  it("warns once its connection is open when anyone can add the bot to a server", async () => {
    const warnings = vi.spyOn(getLogger(), "warn");
    const gateway = fakeGateway();
    const settings: typeof fetch = async (input, init) =>
      new URL(String(input)).pathname === "/api/v10/applications/@me"
        ? Response.json({ id: BOT.applicationId, bot_require_code_grant: false })
        : discord(input, init);
    const surface = new ChatSdkMessagingSurface([
      mountDiscord({ ...BOT, serverConnections: true }, settings, { open: gateway.open }),
    ]);
    const stop = new AbortController();
    stops.push(stop);

    void surface.inboundConnections()[0]!.run(stop.signal);

    await vi.waitFor(() =>
      expect(warnings).toHaveBeenCalledWith(
        expect.stringContaining("Turn on Requires OAuth2 Code Grant"),
      ),
    );
  });
});

describe("the Discord listener", () => {
  const request = discordApi(BOT.botToken, discord);

  /** The listener alone, handing to `deliver` in place of the surface. */
  async function listening(
    deliver: (sent: { id: string; channel_id: string }) => Promise<Response>,
    timing: Partial<DiscordListenerTiming> = {},
    user: Fields = me,
  ) {
    const gateway = fakeGateway();
    const listen = discordListener({
      applicationId: BOT.applicationId,
      request,
      open: gateway.open,
      timing,
    });
    const stop = new AbortController();
    stops.push(stop);
    const removed = vi.fn(async (_server: string) => undefined);
    const closed = listen(
      async (handed) => deliver((await handed.json()) as { id: string; channel_id: string }),
      stop.signal,
      removed,
    );
    const events = await gateway.opened;
    startSession(events, user);
    const send = (fields: Fields = {}) => {
      const sent = message(fields);
      events.dispatch({ t: "MESSAGE_CREATE", d: sent });
      return sent.id;
    };
    return { events, send, removed, stop, closed, close: gateway.close };
  }
  const ok = () => new Response(null, { status: 200 });

  it("gives a message up after its last try, with one error that does not quote it", async () => {
    const errors = vi.spyOn(getLogger(), "error");
    const deliver = vi.fn(async () => new Response(null, { status: 500 }));
    const { send } = await listening(deliver, { retryDelaysMs: [1, 1] });

    send({ content: "a secret plan" });

    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("a secret plan");
  });

  it("hands over nothing the bot posted when its user id is not its application's", async () => {
    const self = { ...me, id: BOT_USER };
    const handed: string[] = [];
    const { send } = await listening(
      async ({ id }) => {
        handed.push(id);
        return ok();
      },
      {},
      self,
    );

    send({ author: self });
    const other = send();

    // One channel hands its messages over in the order they arrived, so the bot's would come first.
    await vi.waitFor(() => expect(handed).toContain(other));
    expect(handed).toEqual([other]);
  });

  it("does not hand a message over again that was refused as it is", async () => {
    const errors = vi.spyOn(getLogger(), "error");
    const deliver = vi.fn(async () => new Response(null, { status: 413 }));
    const { send } = await listening(deliver, { retryDelaysMs: [1] });

    send();

    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith("discord message refused", { status: 413 }),
    );
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("gives a message up that is still being processed past its time, and its channel moves on", async () => {
    const errors = vi.spyOn(getLogger(), "error");
    const handed: string[] = [];
    const { send } = await listening(
      async ({ id }) => {
        handed.push(id);
        return handed.length === 1 ? new Promise<Response>(() => undefined) : ok();
      },
      { deliverMs: 20, retryDelaysMs: [1] },
    );

    const stuck = send({ content: "a secret plan" });
    const next = send();

    await vi.waitFor(() => expect(handed).toEqual([stuck, next]));
    expect(errors).toHaveBeenCalledOnce();
    expect(JSON.stringify(errors.mock.calls)).not.toContain("a secret plan");
  });

  it("hands a channel's messages over in the order they arrived, while other channels go ahead", async () => {
    const handed: string[] = [];
    const first = deferred<Response>();
    let held = false;
    const { send } = await listening(async ({ id }) => {
      handed.push(id);
      if (held) return ok();
      held = true;
      return first.promise;
    });

    const one = send();
    const two = send();
    const elsewhere = send({ channel_id: OTHER_CHANNEL });
    await vi.waitFor(() => expect(handed).toEqual([one, elsewhere]));
    first.resolve(ok());

    await vi.waitFor(() => expect(handed).toEqual([one, elsewhere, two]));
  });

  it("holds one server's backlog to its share, while other servers and direct messages arrive", async () => {
    const errors = vi.spyOn(getLogger(), "error");
    const handed: string[] = [];
    const backedUp = deferred<Response>();
    const { events, send } = await listening(async ({ id, channel_id }) => {
      handed.push(id);
      return channel_id === CHANNEL ? backedUp.promise : ok();
    });
    events.dispatch({
      t: "GUILD_CREATE",
      d: { id: OTHER_GUILD, channels: [{ id: OTHER_GUILD_CHANNEL, type: 0 }], roles: [] },
    });

    const first = send();
    for (let held = 1; held <= MAX_HELD_PER_SOURCE + 1; held += 1) send({ content: "flood" });
    const elsewhere = send({ guild_id: OTHER_GUILD, channel_id: OTHER_GUILD_CHANNEL });
    const direct = send({ guild_id: undefined, channel_id: DIRECT });

    await vi.waitFor(() =>
      expect(handed.toSorted()).toEqual([first, elsewhere, direct].toSorted()),
    );
    expect(errors.mock.calls).toEqual([
      ["discord messages dropped: too many from one server are waiting", { server: GUILD }],
    ]);
  });

  it("drops what arrives once the process holds its most, from wherever it comes", async () => {
    const errors = vi.spyOn(getLogger(), "error");
    const handed: string[] = [];
    const backedUp = deferred<Response>();
    const { send } = await listening(async ({ id }) => {
      handed.push(id);
      return backedUp.promise;
    });
    const conversations = MAX_HELD_EVENTS / MAX_HELD_PER_SOURCE;

    for (let conversation = 0; conversation < conversations; conversation += 1) {
      const channel = String(200000000000000000n + BigInt(conversation));
      for (let held = 0; held < MAX_HELD_PER_SOURCE; held += 1)
        send({ guild_id: undefined, channel_id: channel });
    }
    await vi.waitFor(() => expect(handed).toHaveLength(conversations));
    send();
    await flush();

    expect(handed).toHaveLength(conversations);
    expect(errors.mock.calls).toEqual([["discord messages dropped: too many are waiting"]]);
  });

  it("drops the messages waiting in a channel that was deleted, asking Discord about it once", async () => {
    const warnings = vi.spyOn(getLogger(), "warn");
    const handed: string[] = [];
    const first = deferred<Response>();
    const { events, send } = await listening(
      async ({ id }) => {
        handed.push(id);
        return first.promise;
      },
      { retryDelaysMs: [1, 1] },
    );
    events.dispatch({
      t: "CHANNEL_CREATE",
      d: { id: DELETED_CHANNEL, type: 0, name: "spam", guild_id: GUILD },
    });
    const one = send({ channel_id: DELETED_CHANNEL });
    send({ channel_id: DELETED_CHANNEL, content: "a secret plan" });
    send({ channel_id: DELETED_CHANNEL });
    await vi.waitFor(() => expect(handed).toEqual([one]));

    events.dispatch({ t: "CHANNEL_DELETE", d: { id: DELETED_CHANNEL, guild_id: GUILD } });
    first.resolve(ok());

    await vi.waitFor(() => expect(warnings).toHaveBeenCalledOnce());
    await flush();
    expect(warnings).toHaveBeenCalledWith(
      "discord messages dropped: Discord refused to describe their channel",
      { status: 404, code: 0 },
    );
    expect(requests).toEqual([`GET /channels/${DELETED_CHANNEL}`]);
    expect(handed).toEqual([one]);
  });

  it("resolves a stop only once a message already under way is handed over, and takes none after", async () => {
    const handed: string[] = [];
    const under = deferred<Response>();
    const { send, stop, closed, close } = await listening(async ({ id }) => {
      handed.push(id);
      return under.promise;
    });
    const settled = vi.fn();
    void closed.then(settled);
    const one = send();
    await vi.waitFor(() => expect(handed).toEqual([one]));

    stop.abort();
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    send({ channel_id: OTHER_CHANNEL });
    expect(settled).not.toHaveBeenCalled();
    under.resolve(ok());

    await expect(closed).resolves.toBeUndefined();
    expect(handed).toEqual([one]);
  });

  it("passes on that the bot was removed from a server, and not that a server is out of reach", async () => {
    const { events, removed } = await listening(async () => ok());

    events.dispatch({ t: "GUILD_DELETE", d: { id: OTHER_GUILD, unavailable: true } });
    events.dispatch({ t: "GUILD_DELETE", d: { id: GUILD } });

    await vi.waitFor(() => expect(removed).toHaveBeenCalledOnce());
    expect(removed).toHaveBeenCalledWith(GUILD);
  });

  it("leaves nothing on the holder's signal once the connection was lost or could not be opened", async () => {
    const holder = new AbortController();
    stops.push(holder);
    const opened: DiscordGatewayEvents[] = [];
    const listen = (open: OpenDiscordGateway) =>
      discordListener({ applicationId: BOT.applicationId, request, open })(
        async () => ok(),
        holder.signal,
        async () => undefined,
      );

    const lost = listen(async (events) => {
      opened.push(events);
      return { shards: 1, close: async () => undefined };
    });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    opened[0]!.lost(new Error("The Discord Gateway connection was lost"));
    await expect(lost).rejects.toThrow("was lost");
    await expect(
      listen(async () => {
        throw new Error("Discord refused the session");
      }),
    ).rejects.toThrow("refused");

    expect(getEventListeners(holder.signal, "abort")).toEqual([]);
  });

  it("rejects with what ended the connection once the Gateway is lost", async () => {
    const { events, closed, close } = await listening(async () => ok());
    const lost = new Error("The Discord Gateway did not become ready in time");

    events.lost(lost);

    await expect(closed).rejects.toBe(lost);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
