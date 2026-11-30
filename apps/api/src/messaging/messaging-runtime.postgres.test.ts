import { randomUUID } from "node:crypto";
import type {
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingSurface,
  MessagingWorkspaceAuthorizer,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { MessagingWorkspaceProvider } from "@rakazo/adapters";
import { MessagingDelivery, MessagingInstallations, MessagingWorkspaces } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  teamChatRunClientNonce,
  teamChatRunFromOwner,
} from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { teamChatSenderCanWakeMessageRoutines } from "./messaging-inbound.js";
import { startMessagingRuntime } from "./messaging-runtime.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

type Person = Awaited<ReturnType<typeof provisionMessagingIdentity>>;

/**
 * An organization connected on the deployment's own registration: its rooms answer as the
 * connection's bot, while each member's direct messages stay the personal link they were.
 */
describe.skipIf(!enabled)("rooms of a connected organization (PostgreSQL)", () => {
  /** Of this run only: other suites share the database. */
  const tenant = randomUUID();
  /** The organization the deployment's own registration belongs to. */
  const home = randomUUID();
  const team = `T-${randomUUID()}`;
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let workspaces: MessagingWorkspaces;
  /** Linked their own direct messages long before anyone connected the organization. */
  let owner: Person;
  /** Linked too, and a member of the owner's Space. */
  let teammate: Person;
  /** Linked a bot of their own in a Space the connection has nothing to do with. */
  let outsider: Person;
  let connectionId: string;
  const stops: Array<() => Promise<void>> = [];
  const sendToThread = vi.fn(async () => ({ handle: `fake-sent-${randomUUID()}` }));
  const teamChat = {
    mirrorTranscript: vi.fn(async () => undefined),
    startAgentRun: vi.fn(async () => undefined),
    scheduleAmbientIn: vi.fn(async () => undefined),
    routeToAgent: vi.fn(async () => undefined),
    drop: vi.fn(async () => undefined),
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

  const person = (address: string) =>
    runAsSystem("connected organization fixture", () =>
      provisionMessagingIdentity(db.prisma, {
        provider: "teams",
        address,
        dmThreadId: `teams:fake-direct-${address}`,
      }),
    );
  const authorizer = (
    provider: string,
    workspaceId: string,
    sharedCredential: boolean,
  ): MessagingWorkspaceProvider => ({
    installations: new MessagingInstallations(
      db.prisma,
      {
        put: async (value: string) => ({ ciphertext: `sealed:${value}` }),
        load: async (ciphertext: string) => ciphertext.slice("sealed:".length),
        delete: async () => undefined,
        isRemote: () => false,
      } as unknown as SecretStore,
      {
        provider,
        authorizeUrl: (state) => `https://signin.example.test/?state=${state}`,
        exchange: async () => ({ workspaceId, workspaceName: "Fabrikam", credential: workspaceId }),
      } satisfies MessagingWorkspaceAuthorizer,
      jobs,
    ),
    sharedCredential,
    directWorkspaces: sharedCredential,
  });
  const connect = async (who: Person, provider: string) => {
    const actor: Actor = {
      spaceId: who.spaceId,
      userId: who.userId,
      email: "fake@example.test",
      isDeploymentOwner: false,
    };
    const url = await runAsTenant(actor, () =>
      workspaces.start(actor, { provider, botId: who.botId }),
    );
    await workspaces.complete(actor, new URL(url).searchParams.get("state")!, "fake-code");
    const row = await system.messagingInstallation.findFirstOrThrow({
      where: { provider, userId: who.userId },
    });
    return row.id;
  };

  /** One API process's runtime over the deployment's surface; returns what delivers to it. */
  async function runtime(teamChatBotId?: string) {
    let sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;
    const messaging = {
      platforms: () => [
        {
          provider: "teams",
          capabilities: { direct: true, groups: true, receipt: null, teamRoomsOnly: true },
          homeWorkspaceId: home,
        },
        { provider: "slack", capabilities: { direct: true, groups: true, receipt: null } },
      ],
      onInbound: (next: typeof sink) => {
        sink = next;
      },
      handleWebhook: () => null,
      acknowledge: async () => undefined,
      sendToThread,
    } as unknown as MessagingSurface;
    const events = createThreadEvents(db.prisma);
    const started = await startMessagingRuntime({
      app: new Hono(),
      prisma: db.prisma,
      events,
      jobs,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false, teamChatBotId } as never,
      messaging,
      messagingInstallations: workspaces,
      delivery: new MessagingDelivery({
        prisma: db.prisma,
        messaging,
        events,
        jobs,
        artifacts: { get: vi.fn() },
      }),
      teamChat: teamChat as never,
    });
    stops.push(started.stop);
    return (event: MessagingInboundMessage) => sink!(event);
  }

  const room = (overrides: Partial<MessagingInboundMessage> = {}): MessagingInboundMessage => ({
    type: "message",
    provider: "teams",
    handle: `fake-activity-${randomUUID()}`,
    threadId: "teams:fake-room-thread",
    isDirect: false,
    from: "29:fake-stranger",
    fromLabel: "Ada",
    channelName: "General",
    participants: [],
    content: "@Chief what changed?",
    mediaUrl: null,
    workspaceId: tenant,
    conversationKey: "19:fake-room@thread.tacv2",
    replyThreadId: null,
    kind: "mention",
    senderIsBot: false,
    ...overrides,
  });
  const conversations = (workspaceId: string) =>
    system.externalConversation.findMany({
      where: { workspaceId },
      select: {
        provider: true,
        externalKey: true,
        conversationId: true,
        spaceId: true,
        botId: true,
        userId: true,
        messages: { select: { senderId: true, providerEventId: true, status: true } },
      },
      orderBy: { createdAt: "asc" },
    });
  const personalGroups = (threadId: string) =>
    system.messagingChannel.count({ where: { threadId } });

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    // One after another: a first account also writes the deployment's own settings.
    owner = await person(`29:fake-owner-${randomUUID()}`);
    teammate = await person(`29:fake-teammate-${randomUUID()}`);
    outsider = await person(`29:fake-outsider-${randomUUID()}`);
    const space = await system.space.findUniqueOrThrow({ where: { id: owner.spaceId } });
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId: space.organizationId,
        userId: teammate.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    // Joining the organization may already have put them in its Space.
    await system.spaceMember.upsert({
      where: { spaceId_userId: { spaceId: space.id, userId: teammate.userId } },
      update: {},
      create: {
        id: randomUUID(),
        organizationId: space.organizationId,
        spaceId: space.id,
        userId: teammate.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    workspaces = new MessagingWorkspaces(db.prisma, [
      authorizer("slack", team, false),
      authorizer("teams", tenant, true),
    ]);
    connectionId = await connect(owner, "teams");
  });
  beforeEach(() => {
    for (const mock of [...Object.values(teamChat), sendToThread]) mock.mockClear();
  });
  afterAll(async () => {
    if (!db) return;
    for (const stop of stops) await stop();
    for (const who of [owner, teammate, outsider].filter(Boolean)) {
      await system.organization.deleteMany({ where: { id: who.spaceId } });
      await system.user.deleteMany({ where: { id: who.userId } });
    }
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("answers a connected organization's room as its bot, in a room filed under the connection", async () => {
    const deliver = await runtime();
    const event = room();

    await deliver(event);

    expect(await conversations(tenant)).toEqual([
      {
        provider: "teams",
        externalKey: `${connectionId}:19:fake-room@thread.tacv2`,
        // The thread and the sender stay as the deployment's surface gave them.
        conversationId: "teams:fake-room-thread",
        spaceId: owner.spaceId,
        botId: owner.botId,
        userId: owner.userId,
        messages: [
          { senderId: "29:fake-stranger", providerEventId: event.handle, status: "received" },
        ],
      },
    ]);
    expect(teamChat.startAgentRun).toHaveBeenCalledOnce();
    expect(await personalGroups(event.threadId)).toBe(0);
  });

  it("drops a room of an organization nobody connected, and never links it person by person", async () => {
    const deliver = await runtime();
    const elsewhere = randomUUID();
    const unconnected = room({ workspaceId: elsewhere, threadId: `teams:${randomUUID()}` });
    // Nothing for team chat to take in a connected room either: it is not a personal group.
    const empty = room({ content: " ", threadId: `teams:${randomUUID()}` });

    await deliver(unconnected);
    await deliver(empty);

    expect(await conversations(elsewhere)).toEqual([]);
    expect(await personalGroups(unconnected.threadId)).toBe(0);
    expect(await personalGroups(empty.threadId)).toBe(0);
    expect(teamChat.startAgentRun).not.toHaveBeenCalled();
  });

  it("treats a connection whose bot is archived as none", async () => {
    const deliver = await runtime();
    const event = room();
    await system.bot.update({ where: { id: owner.botId }, data: { archivedAt: new Date() } });
    try {
      await deliver(event);
    } finally {
      await system.bot.update({ where: { id: owner.botId }, data: { archivedAt: null } });
    }

    expect(await system.externalMessage.count({ where: { providerEventId: event.handle } })).toBe(
      0,
    );
    expect(await personalGroups(event.threadId)).toBe(0);
  });

  it("gives the deployment's team-chat bot its own organization's rooms, and a connected one still its connection's", async () => {
    const deliver = await runtime(outsider.botId);

    await deliver(room({ workspaceId: home }));
    await deliver(room());

    expect(await conversations(home)).toMatchObject([
      { provider: "teams", externalKey: "19:fake-room@thread.tacv2", botId: outsider.botId },
    ]);
    expect((await conversations(tenant)).map(({ botId }) => botId)).toEqual([owner.botId]);
  });

  it("keeps an installed workspace's rooms and the team-chat bot's own under the app they came from", async () => {
    const installationId = await connect(owner, "slack");
    const existing = await system.externalConversation.create({
      data: {
        provider: "slack",
        workspaceId: "T-fake-static",
        externalKey: "C-fake-static",
        conversationId: "slack:C-fake-static",
        spaceId: outsider.spaceId,
        botId: outsider.botId,
        userId: outsider.userId,
        thread: { create: { spaceId: outsider.spaceId, userId: outsider.userId } },
      },
    });
    const deliver = await runtime(outsider.botId);
    const slack = { provider: "slack", from: "U-fake", channelName: "launch" } as const;

    // As an installed workspace's own surface delivers it: already addressed and scoped.
    await deliver(
      room({
        ...slack,
        workspaceId: team,
        threadId: `slack~${installationId}:C-fake`,
        conversationKey: `${installationId}:C-fake`,
        installationId,
        installationSpaceId: owner.spaceId,
        installationBotId: owner.botId,
      }),
    );
    await deliver(
      room({
        ...slack,
        workspaceId: "T-fake-static",
        threadId: "slack:C-fake-static",
        conversationKey: "C-fake-static",
      }),
    );

    expect(await conversations(team)).toMatchObject([
      {
        provider: "slack",
        externalKey: `${installationId}:C-fake`,
        conversationId: `slack~${installationId}:C-fake`,
        botId: owner.botId,
      },
    ]);
    // The room the team-chat bot already had is found again, not opened a second time.
    const found = await system.externalConversation.findMany({
      where: { workspaceId: "T-fake-static" },
      select: { id: true, messages: { select: { senderId: true } } },
    });
    expect(found).toEqual([{ id: existing.id, messages: [{ senderId: "U-fake" }] }]);
  });

  it("keeps a member's direct messages the personal link they were before the organization connected", async () => {
    const deliver = await runtime();
    const before = await system.messagingIdentity.findUniqueOrThrow({
      where: { botId: owner.botId },
    });
    const handle = `fake-direct-${randomUUID()}`;

    await deliver(
      room({
        handle,
        isDirect: true,
        kind: "direct",
        from: owner.address,
        threadId: before.dmThreadId!,
        channelName: null,
        conversationKey: undefined,
        content: "what did I miss?",
      }),
    );

    const after = await system.messagingIdentity.findUniqueOrThrow({ where: { id: before.id } });
    expect(after).toMatchObject({
      provider: "teams",
      address: owner.address,
      installationId: null,
      spaceId: owner.spaceId,
      botId: owner.botId,
      dmThreadId: before.dmThreadId,
    });
    // It reached the same bot's own chat, and no team room was opened for it.
    expect(
      await system.message.findMany({
        where: { threadId: owner.threadId, role: "user" },
        select: { clientNonce: true },
      }),
    ).toEqual([{ clientNonce: `messaging:teams:${handle}` }]);
    expect(
      (await conversations(tenant)).every(({ messages }) =>
        messages.every(({ providerEventId }) => providerEventId !== handle),
      ),
    ).toBe(true);
    // A reply still goes to the thread stored with the link, on the deployment's surface.
    const delivery = new MessagingDelivery({
      prisma: db.prisma,
      messaging: { platforms: () => [], sendToThread } as unknown as MessagingSurface,
      events: createThreadEvents(db.prisma),
      jobs,
      artifacts: { get: vi.fn() },
    });
    sendToThread.mockClear();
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
    expect(sendToThread).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: before.dmThreadId, body: "Nothing since yesterday." }),
      expect.anything(),
    );
  });

  describe("who a room message is from", () => {
    const routed = async (from: string) => (await workspaces.routeRoom(room({ from })))!;
    const canWake = (from: string) =>
      runAsSystem("room sender trust", async () =>
        teamChatSenderCanWakeMessageRoutines({ prisma: db.prisma }, await routed(from)),
      );
    /** Whether a run that answers one room message of this sender is the owner's own. */
    const fromOwner = async (from: string) => {
      const deliver = await runtime();
      const event = room({ from });
      await deliver(event);
      const conversation = await system.externalConversation.findFirstOrThrow({
        where: { workspaceId: tenant, botId: owner.botId },
      });
      return runAsSystem("room run ownership", () =>
        teamChatRunFromOwner(db.prisma, {
          externalConversationId: conversation.id,
          sourceClientNonce: teamChatRunClientNonce("teams", event.handle),
        }),
      );
    };

    it("knows the connection's owner by their own linked direct messages", async () => {
      expect(await canWake(owner.address)).toBe(true);
      expect(await fromOwner(owner.address)).toBe(true);
    });

    it("trusts a linked teammate of the connection's Space, though never as the owner", async () => {
      expect(await canWake(teammate.address)).toBe(true);
      expect(await fromOwner(teammate.address)).toBe(false);
    });

    it("treats someone linked in another Space as anyone else in the room", async () => {
      expect(await canWake(outsider.address)).toBe(false);
      expect(await fromOwner(outsider.address)).toBe(false);
      expect(await canWake("29:fake-stranger")).toBe(false);
    });

    it("holds a trusted sender's message for their routines and gives any other straight to the agent", async () => {
      const deliver = await runtime();
      await deliver(room({ from: teammate.address }));
      expect(teamChat.routeToAgent).toHaveBeenCalledOnce();
      expect(teamChat.startAgentRun).not.toHaveBeenCalled();

      await deliver(room({ from: outsider.address }));
      expect(teamChat.routeToAgent).toHaveBeenCalledOnce();
      expect(teamChat.startAgentRun).toHaveBeenCalledOnce();
    });
  });
});
