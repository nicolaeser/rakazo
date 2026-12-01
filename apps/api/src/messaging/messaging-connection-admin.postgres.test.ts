import { randomUUID } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { WorkspaceMessagingConfig } from "@rakazo/adapters";
import {
  ChatSdkMessagingSurface,
  EncryptedSecretStore,
  installedMessaging,
  messagingPlatformsFromEnv,
} from "@rakazo/adapters";
import type { Actor, MessagingInstallationsStatus } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { serverAdmins } from "../auth/admins.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

const APP_ID = "00000000-0000-4000-8000-000000000002";

type Person = { actor: Actor; botId: string };

/**
 * The signed-in calls that connect and change an organization, through the router, with the
 * connections composed as the API composes them and its own server admins. Only Microsoft's
 * sign-in is replaced, answering for the organization the fake code names.
 */
describe.skipIf(!databaseUrl)("organization connections through the router (PostgreSQL)", () => {
  /** The registration's own organization. */
  const home = randomUUID();
  const adminEmail = `fake-admin-${randomUUID()}@example.test`;
  const secondAdminEmail = `fake-admin-${randomUUID()}@example.test`;
  /** The deployment's `RAKAZO_ADMIN_EMAILS`, read as each request asks. */
  const adminEmails = [adminEmail, secondAdminEmail];
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let handler: RPCHandler<Record<string, unknown>>;
  /** As `handler`, for a registration whose sign-in only returns its own organization. */
  let singleOrganization: RPCHandler<Record<string, unknown>>;
  const users: string[] = [];
  const jobs = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
  };

  beforeAll(() => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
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
        id_token: [
          "header",
          Buffer.from(JSON.stringify(claims)).toString("base64url"),
          "signature",
        ].join("."),
      });
    });
    handler = routerFor("MultiTenant");
    singleOrganization = routerFor(undefined);
  });

  /** The router over connections composed for one kind of registration. */
  function routerFor(teamsAppType: string | undefined) {
    const config: WorkspaceMessagingConfig = {
      apiUrl: "https://api.example.test",
      teamsAppId: APP_ID,
      teamsAppPassword: "fake-client-secret",
      teamsAppTenantId: home,
      teamsAppType,
      teamsWorkspaceInstall: "true",
    };
    const { installations } = installedMessaging(
      db.prisma,
      new EncryptedSecretStore("fake-test-encryption-key"),
      config,
      new ChatSdkMessagingSurface(messagingPlatformsFromEnv(config)),
      jobs,
      serverAdmins({ prisma: db.prisma, env: { adminEmails } }),
    );
    const deps = { prisma: db.prisma, messagingInstallations: installations, env: {} };
    // As the app does, so domain errors answer with their own status.
    return new RPCHandler(createRouter(deps as unknown as RouterDeps), {
      clientInterceptors: [
        onError((error, { path, signal }) => handleRpcError(error, path, signal)),
      ],
    });
  }

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (!db) return;
    await system.organization.deleteMany({ where: { id: { in: users } } });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function call(
    actor: Actor,
    procedure: string,
    input: unknown = {},
    through: RPCHandler<Record<string, unknown>> = handler,
  ) {
    const { response } = await through.handle(
      new Request(`http://127.0.0.1/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    const body = (await response!.json()) as { json: Record<string, unknown> };
    return { status: response!.status, json: body.json };
  }

  const bot = (actor: Actor, name: string) =>
    system.bot.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, name, color: "ink" },
    });

  /** Someone with an account, the Space they own and one bot in it. */
  async function person(email = `fake-${randomUUID()}@example.test`): Promise<Person> {
    const id = randomUUID();
    users.push(id);
    const createdAt = new Date();
    await system.user.create({ data: { id, name: "Test Account", email, emailVerified: true } });
    await system.organization.create({ data: { id, name: "Personal", slug: id, createdAt } });
    await system.member.create({
      data: { id: randomUUID(), organizationId: id, userId: id, role: "owner", createdAt },
    });
    await system.space.create({
      data: { id, organizationId: id, name: "Personal", isDefault: true, createdByUserId: id },
    });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId: id,
        organizationId: id,
        userId: id,
        role: "owner",
        createdAt,
      },
    });
    const actor = { userId: id, spaceId: id, email, isDeploymentOwner: false };
    return { actor, botId: (await bot(actor, "First")).id };
  }

  /** As `person`, named a server admin: the only one who connects an organization. */
  function admin(): Promise<Person> {
    const email = `fake-admin-${randomUUID()}@example.test`;
    adminEmails.push(email);
    return person(email);
  }

  /** Signs in with Microsoft to `organization` and finishes as the same person. */
  async function connect(who: Person, organization: string) {
    const started = await call(who.actor, "messaging/installations/start", { provider: "teams" });
    if (started.status !== 200) return started;
    const state = new URL(started.json.url as string).searchParams.get("state")!;
    return call(who.actor, "messaging/installations/complete", { state, code: organization });
  }

  const connectionOf = (organization: string) =>
    system.messagingInstallation.findUnique({
      where: { provider_workspaceId: { provider: "teams", workspaceId: organization } },
      select: { id: true, userId: true, botId: true, answersDirectMessages: true },
    });

  const status = async (actor: Actor) =>
    (await call(actor, "messaging/installations/list")).json as MessagingInstallationsStatus;

  it("connects any organization for a named server admin only once their email is verified", async () => {
    const organization = randomUUID();
    const owner = await person();
    const named = await person(adminEmail);
    await system.user.update({ where: { id: named.actor.userId }, data: { emailVerified: false } });

    const asOwner = await connect(owner, organization);
    const unverified = await connect(named, organization);
    const before = await connectionOf(organization);
    await system.user.update({ where: { id: named.actor.userId }, data: { emailVerified: true } });
    const verified = await connect(named, organization);

    expect([asOwner.status, unverified.status, verified.status]).toEqual([403, 403, 200]);
    expect(before).toBeNull();
    expect(await connectionOf(organization)).toMatchObject({
      userId: named.actor.userId,
      botId: named.botId,
    });
  });

  it("lets the holder set direct messages and change the bot, and returns the connection under its new id", async () => {
    const organization = randomUUID();
    const holder = await admin();
    const second = await bot(holder.actor, "Second");
    expect((await connect(holder, organization)).status).toBe(200);
    const [first] = (await status(holder.actor)).installations;

    const answering = await call(holder.actor, "messaging/installations/setDirectMessages", {
      id: first!.id,
      enabled: true,
    });
    const moved = await call(holder.actor, "messaging/installations/setBot", {
      id: first!.id,
      botId: second.id,
    });

    expect(first).toMatchObject({
      botId: holder.botId,
      botChangeable: true,
      answersDirectMessages: false,
    });
    expect(answering).toEqual({ status: 200, json: { ok: true } });
    expect(moved.status).toBe(200);
    expect(moved.json).toMatchObject({
      botId: second.id,
      botName: "Second",
      answersDirectMessages: true,
    });
    expect(moved.json.id).not.toBe(first!.id);
    expect((await status(holder.actor)).installations).toEqual([moved.json]);
  });

  it("answers someone who learned another person's connection id as if it did not exist", async () => {
    const organization = randomUUID();
    const holder = await admin();
    const intruder = await person();
    expect((await connect(holder, organization)).status).toBe(200);
    const held = (await connectionOf(organization))!;

    const answering = await call(intruder.actor, "messaging/installations/setDirectMessages", {
      id: held.id,
      enabled: true,
    });
    const moved = await call(intruder.actor, "messaging/installations/setBot", {
      id: held.id,
      botId: intruder.botId,
    });
    const removed = await call(intruder.actor, "messaging/installations/remove", { id: held.id });

    expect([answering.status, moved.status, removed.status]).toEqual([404, 404, 200]);
    expect((await status(intruder.actor)).installations).toEqual([]);
    expect(await connectionOf(organization)).toEqual(held);
  });

  it("offers a registration of one organization to a verified server admin, read in the request's own database context", async () => {
    const owner = await person();
    const named = await person(secondAdminEmail);
    const offered = async (who: Person) => {
      const { providers } = (
        await call(who.actor, "messaging/installations/list", {}, singleOrganization)
      ).json as MessagingInstallationsStatus;
      const started = await call(
        who.actor,
        "messaging/installations/start",
        { provider: "teams" },
        singleOrganization,
      );
      return [providers?.[0]?.canConnect, started.status];
    };

    expect(await offered(owner)).toEqual([false, 403]);
    expect(await offered(named)).toEqual([true, 200]);
  });
});
