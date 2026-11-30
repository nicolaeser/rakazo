import { randomUUID } from "node:crypto";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import { TeamsWorkspaceAuthorizer } from "../providers/messaging/teams/teams-workspace-authorizer.js";
import { fakeCleanupJobs } from "../secrets/secret-cleanup.test-support.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { MessagingInstallations } from "./messaging-installations.js";
import { MessagingWorkspaces } from "./messaging-workspaces.js";

const APP_ID = "33333333-3333-4333-8333-333333333333";
/** A tenant and a Slack team of this run only: other suites share the database. */
const TENANT = randomUUID();
const TEAM = `T-${randomUUID()}`;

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
                tid: TENANT,
                iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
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
    const secrets = new EncryptedSecretStore("fake-test-encryption-key");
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
        tenantId: "11111111-1111-4111-8111-111111111111",
        appType: "MultiTenant",
        redirectUri: "https://api.example.test/api/v1/messaging/install/teams/callback",
      },
      microsoftFetch,
    );
    teamsOnly = new MessagingInstallations(prisma, secrets, teams, jobs);
    workspaces = new MessagingWorkspaces(prisma, [
      {
        installations: new MessagingInstallations(prisma, secrets, slack, jobs),
        sharedCredential: false,
        directWorkspaces: false,
      },
      { installations: teamsOnly, sharedCredential: true, directWorkspaces: true },
    ]);
  });
  beforeEach(() => {
    slackFetch.mockClear();
    microsoftFetch.mockClear();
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
      { provider: "slack", directMessages: "workspace", personalLinkAvailable: false },
      { provider: "teams", directMessages: "personal", personalLinkAvailable: true },
    ]);
  });

  it("refuses a second person connecting the same organization", async () => {
    await expect(connect(1, "teams")).rejects.toBeInstanceOf(MessagingInstallRefusedError);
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
    const answers = (provider: string, externalKey: string) =>
      workspaces.answersRoom({ provider, externalKey });
    expect(await answers("teams", `${id}:19:fake-room@thread.tacv2`)).toBe(true);

    await workspaces.remove(actors[0]!, id);

    expect(await answers("teams", `${id}:19:fake-room@thread.tacv2`)).toBe(false);
    // A room of the deployment's own team-chat bot is filed under no connection.
    expect(await answers("teams", "19:fake-room@thread.tacv2")).toBe(true);
    // A workspace with its own credential is refused by its own surface, never here.
    expect(await answers("slack", `${id}:C-fake`)).toBe(true);
  });
});
