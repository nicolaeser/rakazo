import { randomUUID } from "node:crypto";
import type { MessagingSurface } from "@rakazo/adapter-kit";
import type { MessagingWorkspaces, WorkspaceMessagingConfig } from "@rakazo/adapters";
import {
  ChatSdkMessagingSurface,
  EncryptedSecretStore,
  installedMessaging,
  MessagingDelivery,
  messagingPlatformsFromEnv,
  TeamChat,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  expireStuckRun,
  issueMessagingLinkCode,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  teamChatRunClientNonce,
} from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startMessagingRuntime } from "./messaging-runtime.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

const APP_ID = "00000000-0000-4000-8000-000000000001";
const SERVICE_URL = "https://smba.example.test/teams/";
const BOT = `28:${APP_ID}`;

type Person = Awaited<ReturnType<typeof provisionMessagingIdentity>>;

const base64url = (value: string) => Buffer.from(value).toString("base64url");
/** A personal chat's thread id as stored with a link made before rooms existed. */
const storedThreadId = (conversationId: string) =>
  `teams:${base64url(conversationId)}:${base64url(SERVICE_URL)}`;

/**
 * Teams activities through the mounted Teams platform and its SDK, into one API process's
 * runtime, team chat and delivery. Two things are replaced, both Microsoft's: the check of its
 * token on an inbound activity, and the connector call that posts one.
 */
describe.skipIf(!enabled)("Teams through its platform (PostgreSQL)", () => {
  /** Of this run only: other suites share the database. */
  const tenant = randomUUID();
  /** The registration's own organization, written in the settings in another case. */
  const home = randomUUID();
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let messaging: MessagingSurface;
  let workspaces: MessagingWorkspaces;
  let delivery: MessagingDelivery;
  /** Connected the organization `tenant` to their bot. */
  let owner: Person;
  /** Linked their own direct messages before anyone connected their organization. */
  let member: Person;
  /** Owns the bot the deployment answers its own organization's rooms with. */
  let operator: Person;
  let connectionId: string;
  /** Everyone given an account here, removed with their Spaces at the end. */
  const people: Person[] = [];
  const stops: Array<() => Promise<void>> = [];
  /** The accounts the deployment names as its server admins. */
  const admins = new Set<string>();
  let lastActivityId = Date.now();
  const posted: Array<{ conversationId: string; serviceUrl: string; text: string }> = [];
  const jobs = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    pendingUntil: vi.fn(async () => ({ until: null, own: false })),
    lockQueueIn: vi.fn(async () => undefined),
    releaseFollowersIn: vi.fn(async () => undefined),
  };

  const person = async (dmConversationId: string) => {
    const address = `29:fake-${randomUUID()}`;
    const provisioned = await runAsSystem("Teams platform fixture", () =>
      provisionMessagingIdentity(db.prisma, {
        provider: "teams",
        address,
        dmThreadId: storedThreadId(dmConversationId),
      }),
    );
    people.push(provisioned);
    return provisioned;
  };
  /** Someone of an organization who linked no bot, and their personal chat with the app. */
  const stranger = () => ({
    from: `29:fake-${randomUUID()}`,
    chat: `a:fake-personal-${randomUUID()}`,
  });

  const mention = {
    text: "<at>Rakazo</at> ship it?",
    entities: [
      { type: "mention", mentioned: { id: BOT, name: "Rakazo" }, text: "<at>Rakazo</at>" },
    ],
  };
  const activity = (organization: string) => ({
    type: "message",
    id: String(++lastActivityId),
    channelId: "msteams",
    serviceUrl: SERVICE_URL,
    from: { id: "29:fake-colleague", name: "Test Colleague" },
    recipient: { id: BOT, name: "Rakazo" },
    channelData: { tenant: { id: organization } },
  });
  /** A post that starts a thread in a channel: the thread is the post's own. */
  const channelPost = (organization: string, channel: string) => {
    const post = activity(organization);
    return {
      ...post,
      ...mention,
      conversation: {
        id: `${channel};messageid=${post.id}`,
        conversationType: "channel",
        isGroup: true,
      },
      channelData: {
        ...post.channelData,
        team: { id: "19:fake-team@thread.tacv2", name: "Launch" },
        channel: { id: channel, name: "Releases" },
      },
    };
  };
  /** A reply in the thread a channel post started. */
  const threadReply = (organization: string, channel: string, root: string) => ({
    ...channelPost(organization, channel),
    replyToId: root,
    conversation: {
      id: `${channel};messageid=${root}`,
      conversationType: "channel",
      isGroup: true,
    },
  });
  const groupChatMessage = (organization: string, chat: string) => ({
    ...activity(organization),
    ...mention,
    conversation: { id: chat, conversationType: "groupChat", isGroup: true, name: "Launch crew" },
  });
  const directMessage = (organization: string, from: string, conversationId: string) => ({
    ...activity(organization),
    text: "what did I miss?",
    from: { id: from, name: "Test Member" },
    conversation: { id: conversationId, conversationType: "personal", tenantId: organization },
  });

  /** One API process's runtime over the deployment's surface; returns what posts to its webhook. */
  async function runtime(teamChatBotId?: string) {
    const app = new Hono();
    const events = createThreadEvents(db.prisma);
    const started = await startMessagingRuntime({
      app,
      prisma: db.prisma,
      events,
      jobs,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false, teamChatBotId } as never,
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
    stops.push(started.stop);
    return async (received: { id: string }) => {
      const response = await app.request("/api/v1/messaging/webhook/teams", {
        method: "POST",
        headers: { authorization: "Bearer fake-connector-token" },
        body: JSON.stringify(received),
      });
      expect(response.status).toBe(200);
      return received.id;
    };
  }

  /** What was recorded for one channel or chat of an organization. */
  const rooms = (workspaceId: string, roomId: string) =>
    system.externalConversation.findMany({
      where: { provider: "teams", workspaceId, externalKey: { endsWith: roomId } },
      select: {
        externalKey: true,
        spaceId: true,
        botId: true,
        userId: true,
        messages: {
          select: { providerEventId: true, kind: true, replyThreadId: true, status: true },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "asc" },
    });

  /** What an organization's bot recorded of one person's direct messages. */
  const directChats = (workspaceId: string, from: string) =>
    system.externalConversation.findMany({
      where: { provider: "teams", workspaceId, externalKey: { endsWith: from } },
      select: {
        externalKey: true,
        displayName: true,
        spaceId: true,
        botId: true,
        userId: true,
        messages: {
          select: { providerEventId: true, kind: true, replyThreadId: true, status: true },
          orderBy: { createdAt: "asc" },
        },
      },
    });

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

  /** The run a message is answered by, once one is. */
  const runOf = async (providerEventId: string) =>
    (
      await system.externalMessage.findFirstOrThrow({
        where: { providerEventId, runId: { not: null } },
        select: { runId: true },
      })
    ).runId!;

  /**
   * A worker runs `runId` as the executor does: it reads the messages handed to it, says `text`
   * and ends, and its answer is delivered. Returns the run nonces of the messages it read.
   */
  async function finish(runId: string, text: string) {
    const run = await system.run.update({
      where: { id: runId },
      data: { status: "running", startedAt: new Date(), leaseOwner: "fake-worker", leaseFence: 1 },
    });
    const attempt = await system.attempt.create({ data: { runId, fence: 1, status: "running" } });
    const lease = {
      threadId: run.threadId,
      botId: run.botId,
      runId,
      leaseOwner: "fake-worker",
      leaseFence: 1,
    };
    const events = createThreadEvents(db.prisma);
    const read = await runAsTenant(run, () => events.claimSteering({ ...lease, seenIds: [] }));
    await runAsTenant(run, () =>
      events.finalizeRun({
        ...lease,
        spaceId: run.spaceId,
        taskId: run.taskId,
        attemptId: attempt.id,
        outcome: "completed",
        blocks: [{ kind: "text", text }],
      }),
    );
    await delivery.deliverRun(runId);
    const sources = await system.message.findMany({
      where: { id: { in: read.map(({ messageId }) => messageId) } },
      select: { clientNonce: true },
      orderBy: { seq: "asc" },
    });
    return sources.map(({ clientNonce }) => clientNonce);
  }

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    // One after another: a first account also writes the deployment's own settings.
    owner = await person(`a:fake-personal-${randomUUID()}`);
    member = await person(`a:fake-personal-${randomUUID()}`);
    operator = await person(`a:fake-personal-${randomUUID()}`);

    const config: WorkspaceMessagingConfig = {
      apiUrl: "https://api.example.test",
      teamsAppId: APP_ID,
      teamsAppPassword: "fake-client-secret",
      teamsAppTenantId: home.toUpperCase(),
      teamsAppType: "MultiTenant",
      teamsWorkspaceInstall: "true",
    };
    const [platform] = messagingPlatformsFromEnv(config);
    const surface = new ChatSdkMessagingSurface([platform!]);
    await surface.initialize();
    const { app } = platform!.adapter as unknown as {
      app: {
        server: { serviceTokenValidator: { check(header: string, body: unknown): unknown } };
        sendTo(target: unknown, sent: unknown): Promise<{ id: string }>;
      };
    };
    app.server.serviceTokenValidator = {
      check: async (_authorization, body) => ({
        appId: APP_ID,
        from: "azure",
        fromId: "",
        serviceUrl: (body as { serviceUrl: string }).serviceUrl,
        isExpired: () => false,
      }),
    };
    app.sendTo = async (target, sent) => {
      const { conversationId, serviceUrl } = target as Record<string, string>;
      const { type, text } = sent as { type: string; text: string };
      if (type === "message")
        posted.push({ conversationId: conversationId!, serviceUrl: serviceUrl!, text });
      return { id: `fake-sent-${randomUUID()}` };
    };

    // Microsoft's sign-in, answering for the organization the fake code names.
    vi.stubGlobal("fetch", async (url: string | URL | Request, init: RequestInit = {}) => {
      if (String(url).includes("graph.microsoft.com"))
        return Response.json({ value: [{ displayName: "Fabrikam" }] });
      const tid = (init.body as URLSearchParams).get("code");
      const claims = {
        aud: APP_ID,
        tid,
        iss: `https://login.microsoftonline.com/${tid}/v2.0`,
        exp: Math.floor(Date.now() / 1000) + 3600,
      };
      return Response.json({
        access_token: "fake-access-token",
        id_token: ["header", base64url(JSON.stringify(claims)), "signature"].join("."),
      });
    });
    const composed = installedMessaging(
      db.prisma,
      new EncryptedSecretStore("fake-test-encryption-key"),
      config,
      surface,
      jobs,
      { named: true, includes: async (userId) => admins.has(userId) },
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
    connectionId = await connect(owner, tenant);
  });
  beforeEach(() => {
    posted.length = 0;
  });
  afterAll(async () => {
    if (!db) return;
    for (const stop of stops) await stop();
    for (const who of people) {
      await system.organization.deleteMany({ where: { id: who.spaceId } });
      await system.user.deleteMany({ where: { id: who.userId } });
    }
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  /** The person signs in with Microsoft to `organization` and connects it to their bot. */
  const actorOf = (who: Person): Actor => ({
    spaceId: who.spaceId,
    userId: who.userId,
    email: "fake@example.test",
    isDeploymentOwner: false,
  });
  async function connect(who: Person, organization: string) {
    const actor = actorOf(who);
    const url = await runAsTenant(actor, () =>
      workspaces.start(actor, { provider: "teams", botId: who.botId }),
    );
    await workspaces.complete(actor, new URL(url).searchParams.get("state")!, organization);
    const connection = await system.messagingInstallation.findUniqueOrThrow({
      where: { provider_workspaceId: { provider: "teams", workspaceId: organization } },
    });
    return connection.id;
  }
  /** As `connect`, with the administrator's choice that the bot answers direct messages. */
  async function connectAnswering(who: Person, organization: string) {
    const id = await connect(who, organization);
    await system.messagingInstallation.update({
      where: { id },
      data: { answersDirectMessages: true },
    });
    return id;
  }

  it("keeps a linked person's direct messages with their bot before and after their organization connects", async () => {
    const organization = randomUUID();
    const post = await runtime();
    const before = await system.messagingIdentity.findUniqueOrThrow({
      where: { botId: member.botId },
    });
    const conversationId = Buffer.from(before.dmThreadId!.split(":")[1]!, "base64url").toString();

    const first = await post(directMessage(organization, member.address, conversationId));
    await connect(member, organization);
    const second = await post(directMessage(organization, member.address, conversationId));

    expect(
      await system.message.findMany({
        where: { threadId: member.threadId, role: "user" },
        select: { clientNonce: true },
        orderBy: { seq: "asc" },
      }),
    ).toEqual([
      { clientNonce: `messaging:teams:${first}` },
      { clientNonce: `messaging:teams:${second}` },
    ]);
    // The link is the row it was: unscoped, on the same bot, with the thread stored before.
    expect(before).toMatchObject({ address: member.address, installationId: null });
    expect(
      await system.messagingIdentity.findUniqueOrThrow({
        where: { id: before.id },
        select: { address: true, installationId: true, botId: true, dmThreadId: true },
      }),
    ).toEqual({
      address: before.address,
      installationId: null,
      botId: before.botId,
      dmThreadId: before.dmThreadId,
    });
    expect(await system.externalConversation.count({ where: { workspaceId: organization } })).toBe(
      0,
    );

    await runAsSystem("reply to a linked direct message", () =>
      delivery.record({ identityId: before.id }, [
        {
          idempotencyKey: `fake-reply-${randomUUID()}`,
          kind: "dm",
          identityId: before.id,
          body: "Nothing since yesterday.",
        },
      ]),
    );
    expect(posted).toEqual([
      { conversationId, serviceUrl: SERVICE_URL, text: "Nothing since yesterday." },
    ]);
  });

  it("answers a mention in a connected organization's channel as its bot, in the thread it came from", async () => {
    const channel = `19:fake-${randomUUID()}@thread.tacv2`;
    const post = await runtime();

    const root = await post(channelPost(tenant, channel));
    const asked = await post(threadReply(tenant, channel, root));
    // A later thread in the channel, so the room's newest thread is no longer the one answered.
    const later = await post(channelPost(tenant, channel));

    expect(await rooms(tenant, channel)).toEqual([
      {
        externalKey: `${connectionId}:${channel}`,
        spaceId: owner.spaceId,
        botId: owner.botId,
        userId: owner.userId,
        messages: [
          { providerEventId: root, kind: "mention", replyThreadId: root, status: "running" },
          { providerEventId: asked, kind: "mention", replyThreadId: root, status: "running" },
          { providerEventId: later, kind: "mention", replyThreadId: later, status: "running" },
        ],
      },
    ]);

    await answer(asked, "Shipped.");

    expect(posted).toEqual([
      { conversationId: `${channel};messageid=${root}`, serviceUrl: SERVICE_URL, text: "Shipped." },
    ]);
  });

  it("answers a mention in a connected organization's group chat in the chat itself", async () => {
    const chat = `19:fake-${randomUUID()}@thread.v2`;
    const post = await runtime();

    const asked = await post(groupChatMessage(tenant, chat));

    expect(await rooms(tenant, chat)).toEqual([
      {
        externalKey: `${connectionId}:${chat}`,
        spaceId: owner.spaceId,
        botId: owner.botId,
        userId: owner.userId,
        messages: [
          { providerEventId: asked, kind: "mention", replyThreadId: null, status: "running" },
        ],
      },
    ]);

    await answer(asked, "On it.");

    expect(posted).toEqual([{ conversationId: chat, serviceUrl: SERVICE_URL, text: "On it." }]);
  });

  it("drops the same mention from an organization nobody connected, and records nothing", async () => {
    const elsewhere = randomUUID();
    const channel = `19:fake-${randomUUID()}@thread.tacv2`;
    const post = await runtime();

    const asked = await post(channelPost(elsewhere, channel));

    expect(await system.externalConversation.count({ where: { workspaceId: elsewhere } })).toBe(0);
    expect(await system.externalMessage.count({ where: { providerEventId: asked } })).toBe(0);
    // Nor is it linked person by person, as a group is on other chat apps.
    expect(
      await system.messagingChannel.count({
        where: { threadId: storedThreadId(`${channel};messageid=${asked}`) },
      }),
    ).toBe(0);
    expect(posted).toEqual([]);
  });

  it("posts nothing more in an organization's room once it disconnects, not even an answer already under way", async () => {
    const organization = randomUUID();
    const channel = `19:fake-${randomUUID()}@thread.tacv2`;
    const post = await runtime();
    const connection = await connect(member, organization);
    const asked = await post(channelPost(organization, channel));

    await workspaces.remove(actorOf(member), connection);
    await answer(asked, "Too late.");
    await post(channelPost(organization, channel));

    expect(posted).toEqual([]);
    expect(await rooms(organization, channel)).toMatchObject([
      { messages: [{ providerEventId: asked, status: "delivered" }] },
    ]);
  });

  it("answers as the deployment's team-chat bot in the registration's own organization only", async () => {
    const elsewhere = randomUUID();
    const channel = `19:fake-${randomUUID()}@thread.tacv2`;
    const post = await runtime(operator.botId);

    const own = await post(channelPost(home, channel));
    await post(channelPost(elsewhere, channel));

    expect(await rooms(home, channel)).toEqual([
      {
        externalKey: channel,
        spaceId: operator.spaceId,
        botId: operator.botId,
        userId: operator.userId,
        messages: [
          { providerEventId: own, kind: "mention", replyThreadId: own, status: "running" },
        ],
      },
    ]);
    expect(await system.externalConversation.count({ where: { workspaceId: elsewhere } })).toBe(0);
  });

  it("answers a person who linked no bot as their organization's bot, in their personal chat", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    const connection = await connectAnswering(owner, organization);

    const asked = await post(directMessage(organization, from, chat));
    const next = await post(directMessage(organization, from, chat));

    expect(await directChats(organization, from)).toEqual([
      {
        externalKey: `${connection}:${from}`,
        displayName: "Test Member",
        spaceId: owner.spaceId,
        botId: owner.botId,
        userId: owner.userId,
        messages: [
          { providerEventId: asked, kind: "direct", replyThreadId: null, status: "running" },
          { providerEventId: next, kind: "direct", replyThreadId: null, status: "waiting" },
        ],
      },
    ]);
    // Nobody got an account for writing.
    expect(await system.messagingIdentity.count({ where: { address: from } })).toBe(0);

    await answer(asked, "Two things.");

    expect(posted).toEqual([
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "Two things." },
    ]);
  });

  it("answers what a person writes while their organization's bot works with one more answer", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    await connectAnswering(owner, organization);
    const asked = await post(directMessage(organization, from, chat));
    const second = await post(directMessage(organization, from, chat));
    const third = await post(directMessage(organization, from, chat));

    const working = await runOf(asked);
    expect(await finish(working, "First answer.")).toEqual([]);
    const followUp = await runOf(third);
    expect(await finish(followUp, "Both answered.")).toEqual([
      teamChatRunClientNonce("teams", second),
      teamChatRunClientNonce("teams", third),
    ]);

    expect(posted).toEqual([
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "First answer." },
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "Both answered." },
    ]);
    const [conversation] = await directChats(organization, from);
    expect(conversation?.messages.map(({ status }) => status)).toEqual([
      "delivered",
      "delivered",
      "delivered",
    ]);
    expect(
      await system.run.count({
        where: { thread: { externalConversation: { externalKey: conversation?.externalKey } } },
      }),
    ).toBe(2);
  });

  it("answers a person's message that arrives just as their bot's run ends", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    await connectAnswering(owner, organization);
    const asked = await post(directMessage(organization, from, chat));

    const [late] = await Promise.all([
      post(directMessage(organization, from, chat)),
      finish(await runOf(asked), "First answer."),
    ]);
    await finish(await runOf(late), "Late answer.");

    expect(posted).toEqual([
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "First answer." },
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "Late answer." },
    ]);
  });

  it("answers a person's waiting message when the run meant to answer it never starts", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    await connectAnswering(owner, organization);
    const asked = await post(directMessage(organization, from, chat));
    const waited = await post(directMessage(organization, from, chat));
    await finish(await runOf(asked), "First answer.");
    const stalled = await system.run.findUniqueOrThrow({ where: { id: await runOf(waited) } });

    // The stuck-work sweep cancels it, and its reply job then runs at once.
    const expired = await runAsSystem("expire a stalled run", () =>
      db.prisma.$transaction(
        (tx) =>
          expireStuckRun(tx, {
            runId: stalled.id,
            threadId: stalled.threadId,
            status: "queued",
            updatedAt: stalled.updatedAt,
            now: new Date(),
          }),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      ),
    );
    await delivery.deliverRun(stalled.id);
    const replacement = await runOf(waited);
    expect(replacement).toBe(expired?.continuationRunId);
    await finish(replacement, "Second answer.");

    expect(posted).toEqual([
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "First answer." },
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "Second answer." },
    ]);
  });

  it("keeps one person's waiting messages from holding up another person of the same organization", async () => {
    const organization = randomUUID();
    const first = stranger();
    const other = stranger();
    const post = await runtime();
    await connectAnswering(owner, organization);
    await post(directMessage(organization, first.from, first.chat));
    await post(directMessage(organization, first.from, first.chat));

    await post(directMessage(organization, other.from, other.chat));

    const statuses = async (from: string) =>
      (await directChats(organization, from)).flatMap(({ messages }) =>
        messages.map(({ status }) => status),
      );
    expect(await statuses(first.from)).toEqual(["running", "waiting"]);
    expect(await statuses(other.from)).toEqual(["running"]);
  });

  it("leaves that person unanswered while the connection is not set to answer direct messages", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    await connect(owner, organization);

    await post(directMessage(organization, from, chat));

    expect(await system.externalConversation.count({ where: { workspaceId: organization } })).toBe(
      0,
    );
    expect(posted).toEqual([]);
  });

  it("hands a person to their own bot once they link one, keeping what the organization's bot heard", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    await connectAnswering(owner, organization);
    // An account with a bot and no chat app linked, as the dashboard leaves one.
    const account = await person(`a:fake-personal-${randomUUID()}`);
    await system.messagingIdentity.deleteMany({ where: { botId: account.botId } });
    const { code } = await runAsSystem("issue a link code", () =>
      issueMessagingLinkCode(db.prisma, {
        userId: account.userId,
        spaceId: account.spaceId,
        botId: account.botId,
      }),
    );

    const first = await post(directMessage(organization, from, chat));
    const linking = { ...directMessage(organization, from, chat), text: code };
    await post(linking);
    const second = await post(directMessage(organization, from, chat));

    expect(
      (await directChats(organization, from)).map(({ messages }) =>
        messages.map(({ providerEventId }) => providerEventId),
      ),
    ).toEqual([[first]]);
    expect(
      await system.message.findMany({
        where: { threadId: account.threadId, role: "user" },
        select: { clientNonce: true },
      }),
    ).toEqual([{ clientNonce: `messaging:teams:${second}` }]);
  });

  it("posts no answer in a person's chat once their organization disconnects, not even one already under way", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    const connection = await connectAnswering(member, organization);
    const asked = await post(directMessage(organization, from, chat));

    await workspaces.remove(actorOf(member), connection);
    await answer(asked, "Too late.");
    await post(directMessage(organization, from, chat));

    expect(posted).toEqual([]);
    expect(await directChats(organization, from)).toMatchObject([
      { messages: [{ providerEventId: asked, status: "delivered" }] },
    ]);
  });

  it("moves an organization's rooms to a server admin's bot once they take it over, and posts nothing more for the earlier holder", async () => {
    const organization = randomUUID();
    const channel = `19:fake-${randomUUID()}@thread.tacv2`;
    const post = await runtime();
    const earlier = await connect(member, organization);
    const before = await post(channelPost(organization, channel));

    admins.add(operator.userId);
    const taken = await connect(operator, organization);
    const after = await post(channelPost(organization, channel));
    await answer(before, "Too late.");
    await answer(after, "On it.");

    expect(await rooms(organization, channel)).toMatchObject([
      {
        externalKey: `${earlier}:${channel}`,
        botId: member.botId,
        messages: [{ providerEventId: before }],
      },
      {
        externalKey: `${taken}:${channel}`,
        spaceId: operator.spaceId,
        botId: operator.botId,
        userId: operator.userId,
        messages: [{ providerEventId: after }],
      },
    ]);
    expect(posted).toEqual([
      { conversationId: `${channel};messageid=${after}`, serviceUrl: SERVICE_URL, text: "On it." },
    ]);
  });

  it("answers a person who linked no bot as the bot the holder changed the organization to, and no longer as the earlier one", async () => {
    const organization = randomUUID();
    const { from, chat } = stranger();
    const post = await runtime();
    const earlier = await connectAnswering(owner, organization);
    const second = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: "Second", color: "ink" },
    });
    const before = await post(directMessage(organization, from, chat));

    const moved = await workspaces.setBot(actorOf(owner), earlier, second.id);
    const after = await post(directMessage(organization, from, chat));
    await answer(before, "Too late.");
    await answer(after, "Two things.");

    expect(
      (await directChats(organization, from)).map(({ externalKey, botId, messages }) => ({
        externalKey,
        botId,
        events: messages.map(({ providerEventId }) => providerEventId),
      })),
    ).toEqual(
      expect.arrayContaining([
        { externalKey: `${earlier}:${from}`, botId: owner.botId, events: [before] },
        { externalKey: `${moved.id}:${from}`, botId: second.id, events: [after] },
      ]),
    );
    expect(posted).toEqual([
      { conversationId: chat, serviceUrl: SERVICE_URL, text: "Two things." },
    ]);
  });
});
