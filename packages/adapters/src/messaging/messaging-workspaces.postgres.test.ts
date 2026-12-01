import { randomUUID } from "node:crypto";
import type { MessagingInboundMessage, MessagingSurface } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  SpaceOwnerRequiredError,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import { TeamsWorkspaceAuthorizer } from "../providers/messaging/teams/teams-workspace-authorizer.js";
import { fakeCleanupJobs } from "../secrets/secret-cleanup.test-support.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { installedMessaging } from "./messaging-composition.js";
import { MessagingInstallations } from "./messaging-installations.js";
import { MessagingWorkspaces } from "./messaging-workspaces.js";

const APP_ID = "33333333-3333-4333-8333-333333333333";
/** A tenant and a Slack team of this run only: other suites share the database. */
const TENANT = randomUUID();
const TEAM = `T-${randomUUID()}`;
/** The organization the registration itself belongs to. */
const HOME = randomUUID();

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
describePostgres("workspaces of several chat apps (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let workspaces: MessagingWorkspaces;
  let teamsOnly: MessagingInstallations;
  const actors: Actor[] = [];
  const bots: string[] = [];
  const secrets = new EncryptedSecretStore("fake-test-encryption-key");
  const admins = new Set<string>();
  const isServerAdmin = async (userId: string) => admins.has(userId);
  /** The organization Microsoft says the next person signed in to. */
  let signedInTo = TENANT;
  const slackFetch = vi.fn<typeof fetch>(async () =>
    Response.json({ ok: true, access_token: "fake-install-token", team: { id: TEAM, name: "A" } }),
  );
  const microsoftFetch = vi.fn<typeof fetch>(async (url) =>
    String(url).includes("graph.microsoft.com")
      ? Response.json({ value: [{ displayName: "Fabrikam" }] })
      : Response.json({
          access_token: "fake-access-token",
          id_token: [
            "header",
            Buffer.from(
              JSON.stringify({
                aud: APP_ID,
                tid: signedInTo,
                iss: `https://login.microsoftonline.com/${signedInTo}/v2.0`,
                exp: Math.floor(Date.now() / 1000) + 3600,
              }),
            ).toString("base64url"),
            "signature",
          ].join("."),
        }),
  );
  /** As the signed-in person asks, in their own Space. */
  const start = (index: number, provider?: string) =>
    runAsTenant(actors[index]!, () =>
      workspaces.start(actors[index]!, { botId: bots[index]!, provider }),
    );
  const state = async (index: number, provider?: string) =>
    new URL(await start(index, provider)).searchParams.get("state")!;
  const connect = async (index: number, provider: string) =>
    workspaces.complete(actors[index]!, await state(index, provider), "fake-code");
  const row = (provider: string) =>
    system.messagingInstallation.findUnique({
      where: {
        provider_workspaceId: { provider, workspaceId: provider === "teams" ? TENANT : TEAM },
      },
    });
  const answers = (provider: string, externalKey: string) =>
    workspaces.answersRoom({ provider, externalKey });
  const anotherBot = (index: number) =>
    system.bot.create({
      data: {
        spaceId: actors[index]!.spaceId,
        userId: actors[index]!.userId,
        name: "Second",
        color: "ink",
      },
    });
  /** Direct messages people linked themselves, which belong to no connection. */
  const linkedChats = () =>
    system.messagingIdentity.findMany({
      where: { provider: "teams", botId: { in: bots } },
      orderBy: { id: "asc" },
    });
  /** Runs writes at once, each sealing only after all of them read what they are to replace. */
  async function afterAllRead(writes: Array<() => Promise<unknown>>) {
    const put = secrets.put.bind(secrets);
    const read = deferred();
    const sealing = vi.spyOn(secrets, "put").mockImplementation(async (...args) => {
      await read.promise;
      return put(...args);
    });
    try {
      const settled = Promise.allSettled(writes.map((write) => write()));
      await vi.waitFor(() => expect(sealing).toHaveBeenCalledTimes(writes.length), 10_000);
      read.resolve();
      return await settled;
    } finally {
      sealing.mockRestore();
    }
  }
  /** Runs with the second person as a plain member of the first one's Space, with a bot there. */
  async function asPlainMember(run: (member: Actor, botId: string) => Promise<void>) {
    const space = await system.space.findUniqueOrThrow({ where: { id: actors[0]!.spaceId } });
    const member = { ...actors[1]!, spaceId: space.id };
    const joined = {
      organizationId: space.organizationId,
      userId: member.userId,
      role: "member",
      createdAt: new Date(),
    };
    const { id: memberId } = await system.member.create({ data: { id: randomUUID(), ...joined } });
    try {
      // Joining the organization may already have added them to its Space.
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId: space.id, userId: member.userId } },
        update: { role: "member" },
        create: { id: randomUUID(), spaceId: space.id, ...joined },
      });
      const bot = await system.bot.create({
        data: { spaceId: space.id, userId: member.userId, name: "Member's", color: "ink" },
      });
      await run(member, bot.id);
    } finally {
      await system.bot.deleteMany({ where: { spaceId: space.id, userId: member.userId } });
      await system.spaceMember.deleteMany({ where: { spaceId: space.id, userId: member.userId } });
      await system.member.delete({ where: { id: memberId } });
    }
  }
  /** A Teams connection written as one made before only owners and server admins connected. */
  async function earlierConnection(holder: Actor, botId: string, workspaceId: string) {
    const id = randomUUID().replaceAll("-", "");
    const sealed = await secrets.put(
      workspaceId,
      {
        operationId: id,
        traceId: id,
        spaceId: holder.spaceId,
        userId: holder.userId,
        signal: AbortSignal.timeout(10_000),
      },
      { recordId: id },
    );
    await system.messagingInstallation.create({
      data: {
        id,
        provider: "teams",
        workspaceId,
        workspaceName: "Fabrikam",
        spaceId: holder.spaceId,
        userId: holder.userId,
        botId,
        ciphertext: sealed.ciphertext,
      },
    });
    return id;
  }
  const room = (overrides: Partial<MessagingInboundMessage> = {}): MessagingInboundMessage => ({
    type: "message",
    provider: "teams",
    handle: "fake-activity-1",
    threadId: "teams:fake-room",
    isDirect: false,
    from: "29:fake-sender",
    fromLabel: "Ada",
    channelName: "General",
    participants: [],
    content: "hello",
    mediaUrl: null,
    workspaceId: TENANT,
    conversationKey: "19:fake-room@thread.tacv2",
    kind: "mention",
    ...overrides,
  });

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    for (let i = 0; i < 2; i++) {
      const ids = await runAsSystem("workspace fixtures", () =>
        provisionMessagingIdentity(prisma, {
          provider: "workspaces-test",
          address: `fake-${randomUUID()}`,
        }),
      );
      actors.push({
        spaceId: ids.spaceId,
        userId: ids.userId,
        email: "fake@example.test",
        isDeploymentOwner: false,
      });
      bots.push(ids.botId);
    }
    const jobs = fakeCleanupJobs().jobs;
    const slack = new SlackInstallProvider(
      {
        clientId: "fake-client",
        clientSecret: "fake-client-secret",
        signingSecret: "fake-signing-secret",
        redirectUri: "https://api.example.test/api/v1/messaging/install/slack/callback",
      },
      slackFetch,
    );
    const teams = new TeamsWorkspaceAuthorizer(
      {
        appId: APP_ID,
        appPassword: "fake-app-password",
        tenantId: HOME,
        appType: "MultiTenant",
        redirectUri: "https://api.example.test/api/v1/messaging/install/teams/callback",
      },
      microsoftFetch,
    );
    const served = { sharedCredential: true, directWorkspaces: true };
    teamsOnly = new MessagingInstallations(prisma, secrets, teams, jobs, {
      ...served,
      isServerAdmin,
    });
    workspaces = new MessagingWorkspaces(prisma, [
      {
        installations: new MessagingInstallations(prisma, secrets, slack, jobs),
        sharedCredential: false,
        directWorkspaces: false,
      },
      { installations: teamsOnly, ...served },
    ]);
  });
  beforeEach(() => {
    slackFetch.mockClear();
    microsoftFetch.mockClear();
    // Only a server admin connects an organization: the first person is one, the second is not.
    admins.clear();
    admins.add(actors[0]!.userId);
    signedInTo = TENANT;
  });
  afterAll(async () => {
    if (prisma)
      for (const actor of actors) {
        await system.organization.deleteMany({ where: { id: actor.spaceId } });
        await system.user.deleteMany({ where: { id: actor.userId } });
      }
    await close?.();
  });

  it("signs in with the first chat app unless one is named, and with none it does not know", async () => {
    const first = new URL(await start(0));
    const named = new URL(await start(0, "teams"));
    expect([first.hostname, named.hostname]).toEqual(["slack.com", "login.microsoftonline.com"]);
    await expect(start(0, "telegram")).rejects.toBeInstanceOf(ClientError);
  });

  it("finishes with the chat app the sign-in was started for, whichever store is asked", async () => {
    const started = await state(0, "slack");
    // A store of another chat app never trades a code under this sign-in.
    await expect(teamsOnly.complete(actors[0]!, started, "fake-code")).rejects.toBeInstanceOf(
      MessagingInstallRefusedError,
    );
    expect(microsoftFetch).not.toHaveBeenCalled();
    await workspaces.complete(actors[0]!, started, "fake-code");
    expect(slackFetch).toHaveBeenCalledOnce();
    expect(microsoftFetch).not.toHaveBeenCalled();
    expect(await row("slack")).toMatchObject({ userId: actors[0]!.userId, botId: bots[0]! });
    expect(await row("teams")).toBeNull();
  });

  it("connects an organization with no credential and no owner address of its own", async () => {
    await connect(0, "teams");
    const connection = await row("teams");
    expect(connection).toMatchObject({
      workspaceName: "Fabrikam",
      spaceId: actors[0]!.spaceId,
      userId: actors[0]!.userId,
      botId: bots[0]!,
      ownerAddress: null,
    });
    // The sealed value is the tenant id: nothing Microsoft issued is kept.
    expect((await teamsOnly.get("teams", TENANT))?.credential).toBe(TENANT);
    expect(await workspaces.list(actors[0]!)).toMatchObject([
      { provider: "slack", botId: bots[0]! },
      { provider: "teams", workspaceName: "Fabrikam", botId: bots[0]! },
    ]);
    expect(await workspaces.status(actors[0]!)).toEqual([
      {
        provider: "slack",
        directMessages: "workspace",
        personalLinkAvailable: false,
        canConnect: true,
      },
      {
        provider: "teams",
        directMessages: "personal",
        personalLinkAvailable: true,
        canConnect: true,
      },
    ]);
  });

  it("refuses a second person connecting the same organization", async () => {
    await expect(connect(1, "teams")).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(await row("teams")).toMatchObject({ userId: actors[0]!.userId, botId: bots[0]! });
    expect(await workspaces.list(actors[1]!)).toEqual([]);
  });

  it("addresses a connected organization's room to its bot, under the connection", async () => {
    const connection = (await row("teams"))!;
    const event = room();
    expect(await workspaces.routeRoom(event)).toEqual({
      ...event,
      installationId: connection.id,
      installationSpaceId: actors[0]!.spaceId,
      installationBotId: bots[0]!,
      conversationKey: `${connection.id}:19:fake-room@thread.tacv2`,
    });
    expect(await workspaces.routeRoom(room({ isDirect: true, kind: "direct" }))).toBeNull();
    expect(await workspaces.routeRoom(room({ workspaceId: randomUUID() }))).toBeNull();
    // A workspace with its own credential is addressed by its own surface, never here.
    expect(await workspaces.routeRoom(room({ provider: "slack", workspaceId: TEAM }))).toBeNull();
  });

  it("leaves a member's direct-message link alone when their organization disconnects", async () => {
    const connection = (await row("teams"))!;
    const linked = { provider: "teams", address: `29:${randomUUID()}` };
    await system.messagingIdentity.update({
      where: { botId: bots[1]! },
      data: { ...linked, dmThreadId: "teams:fake-direct-thread" },
    });
    await workspaces.remove(actors[1]!, connection.id);
    expect(await row("teams")).not.toBeNull();
    await workspaces.remove(actors[0]!, connection.id);
    expect(await row("teams")).toBeNull();
    expect(await row("slack")).not.toBeNull();
    expect(await workspaces.isActive(connection.id)).toBe(false);
    expect(
      await system.messagingIdentity.findUnique({ where: { provider_address: linked } }),
    ).toMatchObject({ botId: bots[1]!, dmThreadId: "teams:fake-direct-thread" });
  });

  it("stops answering an organization's rooms once its bot is archived or its owner leaves", async () => {
    await connect(0, "teams");
    const connection = (await row("teams"))!;
    expect(await workspaces.isActive(connection.id)).toBe(true);
    await system.bot.update({ where: { id: bots[0]! }, data: { archivedAt: new Date() } });
    expect(await workspaces.routeRoom(room())).toBeNull();
    await system.bot.update({ where: { id: bots[0]! }, data: { archivedAt: null } });
    expect(await workspaces.routeRoom(room())).not.toBeNull();
    const membership = await system.spaceMember.findFirstOrThrow({
      where: { spaceId: actors[0]!.spaceId, userId: actors[0]!.userId },
    });
    await system.spaceMember.delete({ where: { id: membership.id } });
    expect(await workspaces.routeRoom(room())).toBeNull();
    expect(await workspaces.isActive(connection.id)).toBe(false);
    await system.spaceMember.create({ data: membership });
  });

  it("removes a bot's workspaces on every chat app", async () => {
    expect([await row("slack"), await row("teams")]).not.toContain(null);
    await workspaces.removeForBot({
      id: bots[0]!,
      spaceId: actors[0]!.spaceId,
      userId: actors[0]!.userId,
    });
    expect([await row("slack"), await row("teams")]).toEqual([null, null]);
  });

  it("takes no answer for a room of an organization that disconnected, and refuses no other room", async () => {
    await connect(0, "teams");
    const { id } = (await row("teams"))!;
    expect(await answers("teams", `${id}:19:fake-room@thread.tacv2`)).toBe(true);

    await workspaces.remove(actors[0]!, id);

    expect(await answers("teams", `${id}:19:fake-room@thread.tacv2`)).toBe(false);
    // A room of the deployment's own team-chat bot is filed under no connection.
    expect(await answers("teams", "19:fake-room@thread.tacv2")).toBe(true);
    // A workspace with its own credential is refused by its own surface, never here.
    expect(await answers("slack", `${id}:C-fake`)).toBe(true);
  });

  it("tells a plain member of the Space that only its owner connects an organization", async () => {
    await asPlainMember(async (member) => {
      expect(
        (await workspaces.status(member)).map(({ provider, canConnect }) => [provider, canConnect]),
      ).toEqual([
        ["slack", true],
        ["teams", false],
      ]);
    });
  });

  it("starts an organization's sign-in for an owner of the Space only", async () => {
    await asPlainMember(async (member, botId) => {
      const begin = (provider: string) =>
        runAsTenant(member, () => workspaces.start(member, { botId, provider }));
      await expect(begin("teams")).rejects.toBeInstanceOf(SpaceOwnerRequiredError);
      // A workspace with its own credential connects for anyone, as before.
      expect(new URL(await begin("slack")).hostname).toBe("slack.com");
    });
  });

  it("finishes no sign-in for someone who stopped being the Space's owner meanwhile", async () => {
    const started = await state(0, "teams");
    const membership = { spaceId: actors[0]!.spaceId, userId: actors[0]!.userId };
    await system.spaceMember.updateMany({ where: membership, data: { role: "member" } });
    try {
      await expect(workspaces.complete(actors[0]!, started, "fake-code")).rejects.toBeInstanceOf(
        MessagingInstallRefusedError,
      );
    } finally {
      await system.spaceMember.updateMany({ where: membership, data: { role: "owner" } });
    }
    expect(microsoftFetch).not.toHaveBeenCalled();
    expect(await row("teams")).toBeNull();
  });

  it("offers an organization's sign-in to an owner of the Space who is a server admin alone", async () => {
    // Microsoft's sign-in shows only that someone belongs to an organization, in either app type.
    admins.delete(actors[0]!.userId);
    const begin = () => runAsTenant(actors[0]!, () => teamsOnly.start(actors[0]!, bots[0]!));
    expect(await teamsOnly.canConnect(actors[0]!)).toBe(false);
    await expect(begin()).rejects.toMatchObject({ kind: "FORBIDDEN" });
    admins.add(actors[0]!.userId);
    expect(await teamsOnly.canConnect(actors[0]!)).toBe(true);
    expect(new URL(await begin()).hostname).toBe("login.microsoftonline.com");
  });

  it("finishes an organization's sign-in for a server admin only, as composed", async () => {
    // Built as the server builds it, so the chat app's own rule and the lookup reach the sign-in.
    const organization = randomUUID();
    signedInTo = organization;
    vi.stubGlobal("fetch", microsoftFetch);
    const connected = () =>
      system.messagingInstallation.findUnique({
        where: { provider_workspaceId: { provider: "teams", workspaceId: organization } },
      });
    try {
      const { installations: composed } = installedMessaging(
        prisma,
        secrets,
        {
          apiUrl: "https://api.example.test",
          teamsWorkspaceInstall: "true",
          teamsAppId: APP_ID,
          teamsAppPassword: "fake-app-password",
          teamsAppTenantId: HOME,
          teamsAppType: "MultiTenant",
        },
        {
          platforms: () => [
            {
              provider: "teams",
              capabilities: { direct: true, groups: true, receipt: null },
            },
          ],
        } as unknown as MessagingSurface,
        fakeCleanupJobs().jobs,
        { named: true, includes: isServerAdmin },
      );
      const begin = async () =>
        new URL(
          await runAsTenant(actors[0]!, () =>
            composed!.start(actors[0]!, { botId: bots[0]!, provider: "teams" }),
          ),
        ).searchParams.get("state")!;
      // A sign-in started before only server admins connected, or by one who no longer is.
      const started = await begin();
      admins.delete(actors[0]!.userId);
      await expect(composed!.complete(actors[0]!, started, "fake-code")).rejects.toMatchObject({
        kind: "FORBIDDEN",
        message: "Only a server admin can connect this organization.",
      });
      expect(microsoftFetch).not.toHaveBeenCalled();
      expect(await connected()).toBeNull();
      admins.add(actors[0]!.userId);
      await composed!.complete(actors[0]!, await begin(), "fake-code");
      expect(await connected()).toMatchObject({ userId: actors[0]!.userId, botId: bots[0]! });
    } finally {
      vi.unstubAllGlobals();
      await system.messagingInstallation.deleteMany({
        where: { provider: "teams", workspaceId: organization },
      });
    }
  });

  it("lists what its holder can change on an organization, and nothing more on a workspace with its own credential", async () => {
    await connect(0, "slack");
    await connect(0, "teams");
    const [slack, teams] = [(await row("slack"))!, (await row("teams"))!];
    expect(await workspaces.list(actors[0]!)).toEqual([
      {
        id: slack.id,
        provider: "slack",
        workspaceName: "A",
        botId: bots[0]!,
        botName: expect.any(String),
      },
      {
        id: teams.id,
        provider: "teams",
        workspaceName: "Fabrikam",
        botId: bots[0]!,
        botName: expect.any(String),
        botChangeable: true,
        answersDirectMessages: false,
      },
    ]);
  });

  it("lets the holder choose whether the bot answers the organization's direct messages", async () => {
    const { id } = (await row("teams"))!;
    await workspaces.setDirectMessages(actors[0]!, id, true);
    expect(await teamsOnly.activeWorkspace(TENANT)).toMatchObject({ answersDirectMessages: true });
    expect(await workspaces.list(actors[0]!)).toContainEqual(
      expect.objectContaining({ id, answersDirectMessages: true }),
    );
  });

  it("takes that choice from nobody but the holder", async () => {
    const { id } = (await row("teams"))!;
    await expect(workspaces.setDirectMessages(actors[1]!, id, false)).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    expect(await row("teams")).toMatchObject({ answersDirectMessages: true });
  });

  it("lets a plain member holding an earlier organization connection turn its direct messages off, not on", async () => {
    await asPlainMember(async (member, botId) => {
      const id = await earlierConnection(member, botId, randomUUID());
      await expect(workspaces.setDirectMessages(member, id, true)).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
      await system.messagingInstallation.update({
        where: { id },
        data: { answersDirectMessages: true },
      });
      await workspaces.setDirectMessages(member, id, false);
      expect(await system.messagingInstallation.findUnique({ where: { id } })).toMatchObject({
        answersDirectMessages: false,
      });
    });
  });

  it("moves an earlier organization connection a plain member holds to no other bot", async () => {
    await asPlainMember(async (member, botId) => {
      const id = await earlierConnection(member, botId, randomUUID());
      const second = await system.bot.create({
        data: { spaceId: member.spaceId, userId: member.userId, name: "Second", color: "ink" },
      });
      await expect(workspaces.setBot(member, id, second.id)).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
      expect(await system.messagingInstallation.findUnique({ where: { id } })).toMatchObject({
        botId,
      });
    });
  });

  it("opens an organization to more people only while its holder is a server admin", async () => {
    admins.delete(actors[0]!.userId);
    const id = await earlierConnection(actors[0]!, bots[0]!, randomUUID());
    try {
      await expect(teamsOnly.setDirectMessages(actors[0]!, id, true)).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
      admins.add(actors[0]!.userId);
      expect(await teamsOnly.setDirectMessages(actors[0]!, id, true)).toBe(true);
    } finally {
      await system.messagingInstallation.deleteMany({ where: { id } });
    }
  });

  it("gives a workspace with its own credential no such choice and no change of bot", async () => {
    const before = (await row("slack"))!;
    const second = await anotherBot(0);
    await expect(workspaces.setDirectMessages(actors[0]!, before.id, true)).rejects.toMatchObject({
      kind: "BAD_REQUEST",
    });
    await expect(workspaces.setBot(actors[0]!, before.id, second.id)).rejects.toMatchObject({
      kind: "BAD_REQUEST",
    });
    expect(await row("slack")).toEqual(before);
    await system.bot.delete({ where: { id: second.id } });
  });

  it("moves an organization to another of its holder's bots under a new connection, with its choices", async () => {
    const before = (await row("teams"))!;
    const linked = await linkedChats();
    expect(linked).not.toEqual([]);
    const second = await anotherBot(0);

    const moved = await workspaces.setBot(actors[0]!, before.id, second.id);

    expect(moved).toEqual({
      id: expect.not.stringMatching(before.id),
      provider: "teams",
      workspaceName: "Fabrikam",
      botId: second.id,
      botName: "Second",
      botChangeable: true,
      answersDirectMessages: true,
    });
    expect(await row("teams")).toMatchObject({
      id: moved.id,
      botId: second.id,
      userId: actors[0]!.userId,
      createdAt: before.createdAt,
    });
    // The sealed value moved with the record it is bound to.
    expect((await teamsOnly.getById(moved.id))?.credential).toBe(TENANT);
    // The earlier bot's rooms end, and the organization's rooms start again with the new one.
    expect(await answers("teams", `${before.id}:19:fake-room@thread.tacv2`)).toBe(false);
    expect(await workspaces.routeRoom(room())).toMatchObject({
      installationBotId: second.id,
      conversationKey: `${moved.id}:19:fake-room@thread.tacv2`,
    });
    expect(await linkedChats()).toEqual(linked);
  });

  it("renews an organization its holder moved to another bot when they sign in to it again", async () => {
    const before = (await row("teams"))!;
    expect(before.botId).not.toBe(bots[0]!);
    // A sign-in starts with the holder's first bot, as the apps start it.
    await connect(0, "teams");
    expect(await row("teams")).toMatchObject({
      id: before.id,
      botId: before.botId,
      answersDirectMessages: true,
    });
  });

  it("moves an organization to no bot but the holder's own", async () => {
    const before = (await row("teams"))!;
    await expect(workspaces.setBot(actors[0]!, before.id, bots[1]!)).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    expect(await row("teams")).toEqual(before);
  });

  it("changes an organization's bot for nobody but its holder", async () => {
    const before = (await row("teams"))!;
    await expect(workspaces.setBot(actors[1]!, before.id, bots[1]!)).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    expect(await row("teams")).toEqual(before);
  });

  it("keeps one connection when its bot is changed twice at once", async () => {
    const before = (await row("teams"))!;
    const results = await afterAllRead([
      () => workspaces.setBot(actors[0]!, before.id, bots[0]!),
      () => workspaces.setBot(actors[0]!, before.id, bots[0]!),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(
      ClientError,
    );
    const after = (await row("teams"))!;
    expect(after).toMatchObject({ botId: bots[0]!, answersDirectMessages: true });
    expect(after.id).not.toBe(before.id);
  });

  it("hands an organization someone else holds to a server admin who signs in to it", async () => {
    const before = (await row("teams"))!;
    const linked = await linkedChats();
    admins.add(actors[1]!.userId);

    await connect(1, "teams");

    const after = (await row("teams"))!;
    expect(after).toMatchObject({
      spaceId: actors[1]!.spaceId,
      userId: actors[1]!.userId,
      botId: bots[1]!,
      // The earlier holder's choice is not the new holder's.
      answersDirectMessages: false,
    });
    expect(after.id).not.toBe(before.id);
    expect((await teamsOnly.getById(after.id))?.credential).toBe(TENANT);
    expect(await workspaces.list(actors[0]!)).not.toContainEqual(
      expect.objectContaining({ provider: "teams" }),
    );
    // The earlier holder's rooms end, and the organization's rooms start again with the admin's bot.
    expect(await answers("teams", `${before.id}:19:fake-room@thread.tacv2`)).toBe(false);
    expect(await workspaces.routeRoom(room())).toMatchObject({
      installationSpaceId: actors[1]!.spaceId,
      installationBotId: bots[1]!,
      conversationKey: `${after.id}:19:fake-room@thread.tacv2`,
    });
    expect(await linkedChats()).toEqual(linked);
  });

  it("gives an organization to one of two server admins who take it over at once", async () => {
    await asPlainMember(async (member, botId) => {
      // Held by neither of them: their own sign-in would renew it rather than take it over.
      await system.messagingInstallation.deleteMany({
        where: { provider: "teams", workspaceId: TENANT },
      });
      const before = await earlierConnection(member, botId, TENANT);
      const taker = await anotherBot(0);
      const other = await anotherBot(1);
      admins.add(actors[1]!.userId);
      const begin = async (index: number, chosen: string) =>
        new URL(
          await runAsTenant(actors[index]!, () =>
            workspaces.start(actors[index]!, { botId: chosen, provider: "teams" }),
          ),
        ).searchParams.get("state")!;
      const states = [await begin(0, taker.id), await begin(1, other.id)];

      const results = await afterAllRead(
        states.map(
          (started, index) => () => workspaces.complete(actors[index]!, started, "fake-code"),
        ),
      );

      const refused = results.filter((result) => result.status === "rejected");
      expect(refused.map((result) => result.reason)).toEqual([
        expect.any(MessagingInstallRefusedError),
      ]);
      const after = (await row("teams"))!;
      expect(after.id).not.toBe(before);
      expect([taker.id, other.id]).toContain(after.botId);
    });
  });
});
