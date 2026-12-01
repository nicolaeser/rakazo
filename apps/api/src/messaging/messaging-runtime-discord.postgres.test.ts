import { randomInt, randomUUID } from "node:crypto";
import type { MessagingSurface } from "@rakazo/adapter-kit";
import type { MessagingWorkspaces, WorkspaceMessagingConfig } from "@rakazo/adapters";
import {
  ChatSdkMessagingSurface,
  EncryptedSecretStore,
  installedMessaging,
  MessagingDelivery,
  PostgresRealtimeFanout,
  TeamChat,
} from "@rakazo/adapters";
import { mountDiscord } from "@rakazo/adapters/discord-messaging";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  issueMessagingLinkCode,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startMessagingRuntime } from "./messaging-runtime.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

/** A Discord id made up for this run: other suites and earlier runs share the database. */
const digits = () => String(randomInt(10 ** 8)).padStart(8, "0");
const snowflake = () => `10${digits()}${digits()}`;

const BOT = { botToken: "fake-bot-token", applicationId: snowflake() };
const BOT_USER = { id: BOT.applicationId, username: "Rakazo", bot: true };
const LEASE = "messaging-inbound:discord";

type Person = Awaited<ReturnType<typeof provisionMessagingIdentity>>;
/** What the mount takes in place of the socket its Gateway events arrive over. */
type OpenDiscordGateway = NonNullable<NonNullable<Parameters<typeof mountDiscord>[2]>["open"]>;
type DiscordGatewayEvents = Parameters<OpenDiscordGateway>[0];
type Fields = Record<string, unknown>;

/**
 * Discord messages through the mounted Discord platform and its SDK, into an API process's
 * runtime, team chat and delivery. Two things are replaced, both Discord's: its HTTP API, and
 * the socket its Gateway events arrive over.
 */
describe.skipIf(!enabled)("Discord through its platform (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let messaging: MessagingSurface;
  let workspaces: MessagingWorkspaces;
  let delivery: MessagingDelivery;
  let realtime: PostgresRealtimeFanout;
  /** Connected the server `guild` to their bot, and linked their own direct messages. */
  let owner: Person;
  /** Owns the bot the deployment would answer rooms with, were it set as its team-chat bot. */
  let operator: Person;
  /** Has an account and a bot, and nothing linked on Discord yet. */
  let newcomer: Person;
  const guild = snowflake();
  /** The role Discord made for the bot when it joined `guild`. */
  const botRole = snowflake();
  let connectionId: string;

  /** Every Gateway connection opened, in order. */
  const gateways: Array<{ events: DiscordGatewayEvents; closed: boolean }> = [];
  const open: OpenDiscordGateway = async (events) => {
    const gateway = { events, closed: false };
    gateways.push(gateway);
    events.dispatch({ t: "READY", d: { user: BOT_USER } });
    return {
      shards: 1,
      close: async () => {
        gateway.closed = true;
      },
    };
  };
  const dispatch = (t: string, d: Fields) =>
    gateways.findLast(({ closed }) => !closed)!.events.dispatch({ t, d });

  /** What was asked of Discord's API, and the messages posted through it. */
  const requests: string[] = [];
  const posted: Array<{ channelId: string; content: string }> = [];
  /** The channel each thread is in. */
  const threads = new Map<string, string>();
  const discord: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/oauth2/token") {
      // Discord's answer once someone added the bot: the server the fake code names.
      const code = (init.body as URLSearchParams).get("code");
      return Response.json({
        access_token: "fake-access-token",
        guild: { id: code, name: "Fabrikam" },
      });
    }
    const method = init.method ?? "GET";
    const path = url.pathname.slice("/api/v10".length);
    requests.push(`${method} ${path}`);
    const [, channelId, rest] = /^\/channels\/(\d+)(?:\/(.+))?$/.exec(path) ?? [];
    if (channelId && rest === "messages" && method === "POST") {
      const { content } = JSON.parse(String(init.body)) as { content: string };
      posted.push({ channelId, content });
      return Response.json({ id: snowflake() });
    }
    if (channelId && rest === "messages") return Response.json([]);
    if (channelId && !rest)
      return Response.json({
        id: channelId,
        type: threads.has(channelId) ? 11 : 0,
        name: "releases",
        ...(threads.has(channelId) ? { parent_id: threads.get(channelId) } : {}),
      });
    return new Response(null, { status: 204 });
  };

  const jobs = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    pendingUntil: vi.fn(async () => ({ until: null, own: false })),
    lockQueueIn: vi.fn(async () => undefined),
    releaseFollowersIn: vi.fn(async () => undefined),
  };

  /** Generous: a file's first queries open its database connections, slowly on a loaded machine. */
  const eventually = <T>(assertion: () => T | Promise<T>) =>
    vi.waitFor(assertion, { timeout: 10_000, interval: 20 });

  const person = () =>
    runAsSystem("Discord platform fixture", () =>
      provisionMessagingIdentity(db.prisma, {
        provider: "discord",
        address: snowflake(),
        dmThreadId: `discord:@me:${snowflake()}`,
      }),
    );
  const actorOf = (who: Person): Actor => ({
    spaceId: who.spaceId,
    userId: who.userId,
    email: "fake@example.test",
    isDeploymentOwner: false,
  });
  /** The person adds the bot to `server` and connects it to their own bot. */
  async function connect(who: Person, server: string) {
    const actor = actorOf(who);
    const url = await runAsTenant(actor, () =>
      workspaces.start(actor, { provider: "discord", botId: who.botId }),
    );
    await workspaces.complete(actor, new URL(url).searchParams.get("state")!, server);
    const connection = await system.messagingInstallation.findUniqueOrThrow({
      where: { provider_workspaceId: { provider: "discord", workspaceId: server } },
    });
    return connection.id;
  }

  const running: Array<Awaited<ReturnType<typeof startMessagingRuntime>>> = [];
  /** One API process's runtime over the deployment's surface. */
  async function startRuntime(options: { teamChatBotId?: string; prisma?: PrismaClient } = {}) {
    const events = createThreadEvents(db.prisma);
    const started = await startMessagingRuntime({
      app: new Hono(),
      prisma: options.prisma ?? db.prisma,
      events,
      realtime,
      jobs,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: {
        maxUploadSizeBytes: 10,
        messagingOpenSignup: false,
        teamChatBotId: options.teamChatBotId,
      } as never,
      messaging,
      messagingInstallations: workspaces,
      delivery,
      teamChat: new TeamChat({
        prisma: db.prisma,
        events,
        jobs,
        isInstallationActive: (id) => workspaces.isActive(id),
      }),
    });
    running.push(started);
    return started;
  }
  /** A runtime that holds the Gateway connection, with the servers the bot is in described. */
  async function runtime(teamChatBotId?: string) {
    const opened = gateways.length;
    await startRuntime({ teamChatBotId });
    await eventually(() => expect(gateways).toHaveLength(opened + 1));
    describeServer(guild, botRole);
  }
  const describeServer = (server: string, role: string) =>
    dispatch("GUILD_CREATE", {
      id: server,
      channels: [],
      threads: [],
      roles: [{ id: role, name: "Rakazo", managed: true, tags: { bot_id: BOT_USER.id } }],
    });

  /** Someone writes in a server's channel, or in a direct message when `guild_id` is left out. */
  const say = (fields: Fields) => {
    const message = {
      id: snowflake(),
      type: 0,
      guild_id: guild,
      content: "ship it?",
      author: { id: snowflake(), username: "colleague", global_name: "Test Colleague" },
      mentions: [] as Fields[],
      mention_roles: [] as string[],
      attachments: [],
      timestamp: new Date().toISOString(),
      ...fields,
    };
    dispatch("MESSAGE_CREATE", message);
    return message.id;
  };
  const mention = { content: `<@${BOT_USER.id}> ship it?`, mentions: [BOT_USER] };

  /** What was recorded for one channel of a server. */
  const rooms = (server: string, channel: string) =>
    system.externalConversation.findMany({
      where: { provider: "discord", workspaceId: server, externalKey: { endsWith: channel } },
      select: {
        externalKey: true,
        conversationId: true,
        botId: true,
        messages: {
          select: {
            providerEventId: true,
            kind: true,
            replyThreadId: true,
            status: true,
            senderIsBot: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
  /** The message was recorded for its room and has settled into `status`. */
  const recorded = (providerEventId: string, status: string) =>
    eventually(async () =>
      expect(
        await system.externalMessage.findFirst({
          where: { providerEventId },
          select: { status: true },
        }),
      ).toEqual({ status }),
    );
  /** A room message that reached nobody was dropped, which is the end of its processing. */
  const dropped = (count: number) => {
    const info = vi.mocked(getLogger().info);
    return eventually(() =>
      expect(
        info.mock.calls.filter(
          ([message, fields]) =>
            message === "messaging inbound dropped" &&
            (fields as Fields).reason === "room of no connected workspace",
        ),
      ).toHaveLength(count),
    );
  };

  /** The run a room message started says `text` and ends, and its answer is delivered. */
  async function answer(providerEventId: string, text: string) {
    const message = await system.externalMessage.findFirstOrThrow({
      where: { providerEventId, runId: { not: null } },
      include: { externalConversation: { include: { thread: true } } },
    });
    const thread = message.externalConversation.thread!;
    const last = await system.message.findFirstOrThrow({
      where: { threadId: thread.id },
      orderBy: { seq: "desc" },
    });
    await system.message.create({
      data: {
        threadId: thread.id,
        seq: last.seq + 1,
        role: "bot",
        botId: message.externalConversation.botId,
        runId: message.runId,
        blocks: [{ kind: "text", text }],
      },
    });
    await system.run.update({ where: { id: message.runId! }, data: { status: "completed" } });
    await delivery.deliverRun(message.runId!);
  }

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    // A run that was killed leaves its hold on the connection behind for half a minute.
    await system.$executeRaw`DELETE FROM "leases" WHERE "key" = ${LEASE}`;
    realtime = new PostgresRealtimeFanout({ connectionString: databaseUrl!, publisher: db.pool });
    // One after another: a first account also writes the deployment's own settings.
    owner = await person();
    operator = await person();
    newcomer = await person();
    await system.messagingIdentity.delete({ where: { botId: newcomer.botId } });

    // The sign-in that connects a server calls Discord by itself.
    vi.stubGlobal("fetch", discord);
    const config: WorkspaceMessagingConfig = {
      apiUrl: "https://api.example.test",
      discordBotToken: BOT.botToken,
      discordApplicationId: BOT.applicationId,
      discordClientSecret: "fake-client-secret",
    };
    const surface = new ChatSdkMessagingSurface([mountDiscord(BOT, discord, { open })]);
    const composed = installedMessaging(
      db.prisma,
      new EncryptedSecretStore("fake-test-encryption-key"),
      config,
      surface,
      jobs,
    );
    messaging = composed.messaging!;
    workspaces = composed.installations!;
    delivery = new MessagingDelivery({
      prisma: db.prisma,
      messaging,
      events: createThreadEvents(db.prisma),
      jobs,
      artifacts: { get: vi.fn() },
      answersRoom: (room) => workspaces.answersRoom(room),
    });
    connectionId = await connect(owner, guild);
  });
  beforeEach(() => {
    vi.stubGlobal("fetch", discord);
    vi.spyOn(getLogger(), "info");
    requests.length = 0;
    posted.length = 0;
  });
  afterEach(async () => {
    // The next case's runtime opens the connection, so this one's lets it go.
    for (const started of running) await started.stopReceiving();
  });
  afterAll(async () => {
    if (!db) return;
    for (const started of running) await started.stop();
    await realtime.close();
    for (const who of [owner, operator, newcomer].filter(Boolean)) {
      await system.organization.deleteMany({ where: { id: who.spaceId } });
      await system.user.deleteMany({ where: { id: who.userId } });
    }
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("links a person by the code they send in a direct message, and their next one reaches their bot", async () => {
    const address = snowflake();
    const channel = snowflake();
    const direct = (content: string) =>
      say({
        guild_id: undefined,
        channel_id: channel,
        content,
        author: { id: address, username: "newcomer", global_name: "Test Newcomer" },
      });
    const { code } = await runAsSystem("issue a link code", () =>
      issueMessagingLinkCode(db.prisma, {
        userId: newcomer.userId,
        spaceId: newcomer.spaceId,
        botId: newcomer.botId,
      }),
    );
    await runtime();

    direct(code);
    const linked = await eventually(() =>
      system.messagingIdentity.findUniqueOrThrow({
        where: { provider_address: { provider: "discord", address } },
      }),
    );
    const asked = direct("what did I miss?");

    await eventually(async () =>
      expect(
        await system.message.findMany({
          where: { threadId: newcomer.threadId, role: "user" },
          select: { clientNonce: true },
        }),
      ).toEqual([{ clientNonce: `messaging:discord:${asked}` }]),
    );
    // Linked person by person: of no server and no connection.
    expect(linked).toMatchObject({
      botId: newcomer.botId,
      dmThreadId: `discord:@me:${channel}`,
      installationId: null,
    });
    await runAsSystem("reply to a linked direct message", () =>
      delivery.record({ identityId: linked.id }, [
        {
          idempotencyKey: `fake-reply-${randomUUID()}`,
          kind: "dm",
          identityId: linked.id,
          body: "Nothing since yesterday.",
        },
      ]),
    );
    expect(posted).toEqual([
      { channelId: channel, content: expect.stringMatching(/^Linked\./) },
      { channelId: channel, content: "Nothing since yesterday." },
    ]);
  });

  it("answers a mention in a connected server's channel as its bot, in the channel, and starts no thread", async () => {
    const channel = snowflake();
    await runtime();

    const asked = say({ channel_id: channel, ...mention });
    await recorded(asked, "running");

    expect(await rooms(guild, channel)).toEqual([
      {
        externalKey: `${connectionId}:${channel}`,
        conversationId: `discord:${guild}:${channel}`,
        botId: owner.botId,
        messages: [
          {
            providerEventId: asked,
            kind: "mention",
            replyThreadId: null,
            status: "running",
            senderIsBot: false,
          },
        ],
      },
    ]);

    await answer(asked, "Shipped.");

    expect(posted).toEqual([{ channelId: channel, content: "Shipped." }]);
    expect(requests.filter((request) => request.endsWith("/threads"))).toEqual([]);
  });

  it("answers a mention inside a thread in that thread, and one in its channel afterwards in the channel", async () => {
    const channel = snowflake();
    const thread = snowflake();
    threads.set(thread, channel);
    await runtime();

    const inThread = say({ channel_id: thread, ...mention });
    await recorded(inThread, "running");
    const inChannel = say({ channel_id: channel, ...mention });
    await recorded(inChannel, "running");

    expect(await rooms(guild, channel)).toMatchObject([
      {
        externalKey: `${connectionId}:${channel}`,
        messages: [
          { providerEventId: inThread, kind: "mention", replyThreadId: thread },
          { providerEventId: inChannel, kind: "mention", replyThreadId: null },
        ],
      },
    ]);

    await answer(inThread, "Done in here.");
    await answer(inChannel, "Done out here.");

    expect(posted).toEqual([
      { channelId: thread, content: "Done in here." },
      { channelId: channel, content: "Done out here." },
    ]);
  });

  it("takes a mention of the role Discord made for the bot as a mention of the bot", async () => {
    const channel = snowflake();
    await runtime();

    const asked = say({
      channel_id: channel,
      content: `<@&${botRole}> ship it?`,
      mention_roles: [botRole],
    });
    await recorded(asked, "running");

    expect(await rooms(guild, channel)).toMatchObject([
      { messages: [{ providerEventId: asked, kind: "mention" }] },
    ]);
  });

  it("takes a message that mentions nobody as one the bot only overheard", async () => {
    const channel = snowflake();
    await runtime();

    const said = say({ channel_id: channel, content: "lunch?" });
    await recorded(said, "observed");

    expect(await rooms(guild, channel)).toMatchObject([
      { messages: [{ providerEventId: said, kind: "ambient", senderIsBot: false }] },
    ]);
    expect(posted).toEqual([]);
  });

  it("records another bot's message as written by a bot", async () => {
    const channel = snowflake();
    await runtime();

    const automated = say({
      channel_id: channel,
      content: "deploy finished",
      author: { id: snowflake(), username: "deploys", bot: true },
    });
    await recorded(automated, "observed");

    expect(await rooms(guild, channel)).toMatchObject([
      { messages: [{ providerEventId: automated, senderIsBot: true }] },
    ]);
  });

  it.each([
    ["without a team-chat bot", () => undefined],
    ["with the deployment's team-chat bot set", () => operator.botId],
  ])(
    "drops a mention from a server nobody connected and records nothing, %s",
    async (_label, teamChatBotId) => {
      const elsewhere = snowflake();
      const channel = snowflake();
      await runtime(teamChatBotId());
      describeServer(elsewhere, snowflake());

      const asked = say({ guild_id: elsewhere, channel_id: channel, ...mention });
      await dropped(1);

      expect(await system.externalConversation.count({ where: { workspaceId: elsewhere } })).toBe(
        0,
      );
      expect(await system.externalMessage.count({ where: { providerEventId: asked } })).toBe(0);
      // Nor is it linked person by person, as a group is on other chat apps.
      expect(
        await system.messagingChannel.count({
          where: { threadId: { startsWith: `discord:${elsewhere}:` } },
        }),
      ).toBe(0);
      expect(posted).toEqual([]);
    },
  );

  it("leaves a server it is disconnected from, and posts nothing more there", async () => {
    const server = snowflake();
    const channel = snowflake();
    await runtime();
    describeServer(server, snowflake());
    const connection = await connect(operator, server);
    const asked = say({ guild_id: server, channel_id: channel, ...mention });
    await recorded(asked, "running");

    await workspaces.remove(actorOf(operator), connection);
    await answer(asked, "Too late.");
    say({ guild_id: server, channel_id: channel, ...mention });
    await dropped(1);

    expect(requests).toContain(`DELETE /users/@me/guilds/${server}`);
    expect(posted).toEqual([]);
    expect(await rooms(server, channel)).toMatchObject([
      { messages: [{ providerEventId: asked, status: "delivered" }] },
    ]);
  });

  it("ends a server's connection once the bot is removed from it, so another Space owner can connect it", async () => {
    const server = snowflake();
    const channel = snowflake();
    await runtime();
    describeServer(server, snowflake());
    await connect(operator, server);

    dispatch("GUILD_DELETE", { id: server });
    await eventually(async () =>
      expect(
        await system.messagingInstallation.count({
          where: { provider: "discord", workspaceId: server },
        }),
      ).toBe(0),
    );
    const asked = say({ guild_id: server, channel_id: channel, ...mention });
    await dropped(1);

    expect(await system.externalMessage.count({ where: { providerEventId: asked } })).toBe(0);
    await connect(newcomer, server);
    expect(
      await system.messagingInstallation.findUniqueOrThrow({
        where: { provider_workspaceId: { provider: "discord", workspaceId: server } },
        select: { spaceId: true, botId: true },
      }),
    ).toEqual({ spaceId: newcomer.spaceId, botId: newcomer.botId });
  });

  it("wakes the routine a linked person set for Discord messages, in place of the bot's own answer", async () => {
    const channel = snowflake();
    const routine = await system.routine.create({
      data: {
        spaceId: owner.spaceId,
        botId: owner.botId,
        userId: owner.userId,
        name: "Release desk",
        prompt: "Handle release requests.",
        crons: [],
        active: true,
        messageProvider: "discord",
      },
    });
    try {
      await runtime();

      const asked = say({
        channel_id: channel,
        ...mention,
        author: { id: owner.address, username: "owner", global_name: "Test Owner" },
      });
      await recorded(asked, "ignored");

      expect(
        await system.externalMessage.findFirstOrThrow({
          where: { providerEventId: asked },
          select: { engagementReason: true, runId: true },
        }),
      ).toEqual({ engagementReason: "message_routine_wake", runId: null });
    } finally {
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("opens the Gateway in one of two processes, and in the other once the first lets go", async () => {
    await runtime();
    const [first] = running.slice(-1);
    const before = gateways.length;
    // The second process's attempts to take the connection, which the first one holds.
    let takes = 0;
    const counted = new Proxy(db.prisma, {
      get(target, name, receiver) {
        if (name !== "$queryRaw") return Reflect.get(target, name, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const rows = await target.$queryRaw(strings, ...values);
          if (strings.join("?").includes(`INSERT INTO "leases"`)) takes += 1;
          return rows;
        };
      },
    });

    await startRuntime({ prisma: counted });
    await eventually(() => expect(takes).toBeGreaterThan(0));
    expect(gateways).toHaveLength(before);

    await first!.stopReceiving();

    await eventually(() => expect(gateways).toHaveLength(before + 1));
    expect(gateways.slice(-2).map(({ closed }) => closed)).toEqual([true, false]);
  });
});
