import { randomBytes } from "node:crypto";
import type {
  MessagingInstallation,
  MessagingInstallationStore,
  MessagingWorkspaceAuthorizer,
  SecretStore,
} from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import type { Actor, MessagingInstallationSummary } from "@rakazo/contracts";
import { ClientError, chatAppWorkspaceKind, deadlineSignal, retry, withAbort } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  IsolationError,
  isOwnerRole,
  isUniqueViolation,
  requireSpaceOwner,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { SecretCleanup, SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import {
  cleanUpUnsavedSecret,
  finishSecretCleanup,
  recordSecretCleanup,
  savedSecretIn,
} from "../secrets/secret-cleanup.js";
import { installationSenderAddress } from "./installed-messaging-surface.js";

/** How long a removal waits for the chat app to end its side, tries included. */
const DISCONNECT_TIMEOUT_MS = 10_000;

/** Whether an account is a server admin of this deployment. */
export type ServerAdminLookup = (userId: string) => Promise<boolean>;

/** How the deployment serves one chat app's workspaces. */
export type MessagingWorkspaceServing = {
  /**
   * True when the deployment's one registration serves every workspace: a connection then holds no
   * credential of its own, only who answers the workspace's rooms, and its messages stay on the
   * deployment's surface. Connecting one is a Space owner's act, and also a server admin's where
   * the platform's sign-in shows only membership; a server admin can take one over, and its holder
   * can move it to another bot. Otherwise each workspace installs the app with its own credential
   * and is served on its own surface.
   */
  sharedCredential: boolean;
  /**
   * Whether its platform names the workspace a direct message came from, so a connection can be
   * set to answer the people in its workspace who linked no bot of their own.
   */
  directWorkspaces: boolean;
};

type MessagingRegistration = MessagingWorkspaceServing & {
  /** Absent where nobody is a server admin: a process that connects no workspaces. */
  isServerAdmin?: ServerAdminLookup | undefined;
};

const CHANGED = "This connection changed. Try again.";

/**
 * One chat app's connected workspaces. OAuth state is short-lived, single-use and tied to a user,
 * space and bot.
 */
export class MessagingInstallations implements MessagingInstallationStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    readonly provider: MessagingWorkspaceAuthorizer,
    private readonly cleanupJobs: SecretCleanupDeps["jobs"],
    private readonly served: MessagingRegistration = {
      sharedCredential: false,
      directWorkspaces: false,
    },
  ) {}

  private get cleanup(): SecretCleanupDeps {
    return { prisma: this.prisma, secrets: this.secrets, jobs: this.cleanupJobs };
  }

  /** Why only a server admin may connect here, in the words this chat app's people use. */
  private get adminOnly(): string {
    return `Only a server admin can connect this ${chatAppWorkspaceKind(this.provider.provider)}.`;
  }

  private async isServerAdmin(userId: string): Promise<boolean> {
    return (await this.served.isServerAdmin?.(userId)) ?? false;
  }

  /**
   * Whether only a server admin connects a workspace here: the shared registration answers any
   * workspace someone signs in to, and this platform's sign-in does not show they administer it.
   */
  private get adminConnects(): boolean {
    return this.served.sharedCredential && Boolean(this.provider.signInProvesMembershipOnly);
  }

  /**
   * Moving a connection to another bot or opening it to more people asks what connecting it would.
   * One made before that rule, or whose holder is no longer a server admin, keeps answering as it
   * did, and its holder can still narrow or end it.
   */
  private async requireConnector(held: { spaceId: string; userId: string }): Promise<void> {
    const member = await this.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: held.spaceId, userId: held.userId } },
      select: { role: true },
    });
    if (!member || !isOwnerRole(member.role))
      throw new ClientError("FORBIDDEN", "Only an owner of the Space can change this connection");
    if (this.adminConnects && !(await this.isServerAdmin(held.userId)))
      throw new ClientError("FORBIDDEN", "Only a server admin can change this connection");
  }

  /** Whether this person may connect a workspace of this chat app from their open Space. */
  async canConnect(actor: Actor): Promise<boolean> {
    if (!this.served.sharedCredential) return true;
    const member = await runAsSystem("check who may connect a messaging workspace", () =>
      this.prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
        select: { role: true },
      }),
    );
    if (!member || !isOwnerRole(member.role)) return false;
    return !this.adminConnects || this.isServerAdmin(actor.userId);
  }

  /** Without a chosen bot, the workspace answers as the user's first bot in the current space. */
  async start(actor: Actor, botId?: string): Promise<string> {
    if (this.served.sharedCredential) {
      await runAsSystem("check who may connect a messaging workspace", () =>
        requireSpaceOwner(this.prisma, actor),
      );
      if (this.adminConnects && !(await this.isServerAdmin(actor.userId)))
        throw new ClientError("FORBIDDEN", this.adminOnly);
    }
    const bot = botId
      ? await this.prisma.bot.findFirst({
          where: { id: botId, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
          select: { id: true, spaceId: true },
        })
      : await this.defaultBot(actor);
    if (!bot) throw new IsolationError("Bot not found");
    const state = randomBytes(32).toString("base64url");
    await runAsSystem("start messaging workspace installation", async () => {
      await this.prisma.messagingInstallSession.deleteMany({
        where: { userId: actor.userId, expiresAt: { lt: new Date() } },
      });
      await this.prisma.messagingInstallSession.create({
        data: {
          id: credentialDigest(state),
          provider: this.provider.provider,
          spaceId: bot.spaceId,
          userId: actor.userId,
          botId: bot.id,
          expiresAt: new Date(Date.now() + 10 * 60_000),
        },
      });
    });
    return this.provider.authorizeUrl(state);
  }

  private defaultBot(actor: Actor) {
    return runAsSystem("resolve default messaging bot", () =>
      this.prisma.bot.findFirst({
        where: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, spaceId: true },
      }),
    );
  }

  /** Only the user who started it may finish, so a forwarded authorize link cannot attach their workspace. */
  async complete(actor: Actor, state: string, code: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length > 4096)
      throw MessagingInstallRefusedError.expired();
    await runAsSystem("complete messaging workspace installation", async () => {
      const session = await this.prisma.messagingInstallSession.findUnique({
        where: { id: credentialDigest(state) },
      });
      if (
        !session ||
        session.userId !== actor.userId ||
        session.provider !== this.provider.provider ||
        session.expiresAt <= new Date()
      )
        throw MessagingInstallRefusedError.expired();
      const claimed = await this.prisma.messagingInstallSession.deleteMany({
        where: { id: session.id, expiresAt: { gt: new Date() } },
      });
      if (claimed.count !== 1) throw MessagingInstallRefusedError.expired();
      // Membership and bot ownership can change while the platform is authorizing.
      const bot = await this.prisma.bot.findFirst({
        where: {
          id: session.botId,
          spaceId: session.spaceId,
          userId: session.userId,
          archivedAt: null,
        },
      });
      const member = await this.prisma.spaceMember.findFirst({
        where: { spaceId: session.spaceId, userId: session.userId },
      });
      // The bot was archived or the person left the Space: starting again picks one they have.
      if (!bot || !member) throw MessagingInstallRefusedError.expired();
      const noun = chatAppWorkspaceKind(this.provider.provider);
      const shared = this.served.sharedCredential;
      if (shared && !isOwnerRole(member.role))
        throw new MessagingInstallRefusedError(
          "FORBIDDEN",
          `Only an owner of this Space can connect this ${noun}.`,
        );
      const admin = shared && (await this.isServerAdmin(session.userId));
      if (this.adminConnects && !admin)
        throw new MessagingInstallRefusedError("FORBIDDEN", this.adminOnly);
      const external = await this.provider.exchange(code);
      const where = {
        provider_workspaceId: { provider: session.provider, workspaceId: external.workspaceId },
      };
      const existing = await this.prisma.messagingInstallation.findUnique({ where });
      // The person's own connection in this Space stays theirs whichever bot it answers as: signing
      // in again renews it, and moving it to another bot is a change of bot.
      const heldElsewhere =
        existing && (existing.spaceId !== session.spaceId || existing.userId !== session.userId);
      const held = () =>
        new MessagingInstallRefusedError(
          "CONFLICT",
          `Someone else already connected this ${noun}.`,
        );
      if (heldElsewhere && !admin) throw held();
      // A server admin takes over a workspace someone else holds: that connection ends, and the
      // workspace's rooms start again under a new one.
      const takenOver = heldElsewhere ? existing : undefined;
      const kept = existing && !takenOver ? existing : undefined;
      const id = kept?.id ?? randomBytes(16).toString("hex");
      const ownerAddress = external.ownerId
        ? installationSenderAddress(external.workspaceId, external.ownerId)
        : null;
      const sealed = await this.secrets.put(
        external.credential,
        {
          operationId: id,
          traceId: id,
          spaceId: session.spaceId,
          userId: session.userId,
          signal: AbortSignal.timeout(10_000),
        },
        { recordId: id },
      );
      const replaced = takenOver
        ? credential(takenOver.id, takenOver.ciphertext)
        : kept && kept.ciphertext !== sealed.ciphertext
          ? credential(id, kept.ciphertext)
          : undefined;
      try {
        await this.prisma.$transaction(async (tx) => {
          if (kept) {
            // Compare owner and previous ciphertext: disconnect/reinstall must not be undone.
            const updated = await tx.messagingInstallation.updateMany({
              where: {
                id,
                spaceId: session.spaceId,
                userId: session.userId,
                botId: kept.botId,
                ciphertext: kept.ciphertext,
              },
              data: {
                ciphertext: sealed.ciphertext,
                workspaceName: external.workspaceName,
                ownerAddress,
              },
            });
            if (updated.count !== 1) throw new MessagingInstallRefusedError("CONFLICT", CHANGED);
            if (replaced) await recordSecretCleanup(this.cleanup, tx, replaced);
          } else {
            // The earlier connection goes in the transaction that brings the new one, so a failure
            // partway leaves the workspace connected as it was.
            if (takenOver && !(await this.dropIn(tx, takenOver)))
              throw new MessagingInstallRefusedError("CONFLICT", CHANGED);
            // The unique workspace key prevents concurrent installs claiming two tenants.
            await tx.messagingInstallation.create({
              data: {
                id,
                provider: session.provider,
                workspaceId: external.workspaceId,
                workspaceName: external.workspaceName,
                spaceId: session.spaceId,
                userId: session.userId,
                botId: session.botId,
                ciphertext: sealed.ciphertext,
                ownerAddress,
              },
            });
          }
          await savedSecretIn(this.cleanup, tx, sealed.ciphertext);
        });
      } catch (error) {
        // A transport error may happen after a committed write; the cleanup spares a credential
        // the installation holds after all.
        await cleanUpUnsavedSecret(this.cleanup, credential(id, sealed.ciphertext));
        // Another space installed the same workspace first.
        if (!kept && isUniqueViolation(error)) throw held();
        throw error;
      }
      if (replaced) await finishSecretCleanup(this.cleanup, replaced);
    });
  }

  /** A user's workspaces from every space they belong to: the connection is theirs, not the space's. */
  async list(actor: Actor): Promise<MessagingInstallationSummary[]> {
    const rows = await runAsSystem("list a user's messaging workspaces", () =>
      this.prisma.messagingInstallation.findMany({
        where: {
          provider: this.provider.provider,
          userId: actor.userId,
          space: { memberships: { some: { userId: actor.userId } } },
        },
        select: {
          id: true,
          provider: true,
          workspaceName: true,
          botId: true,
          answersDirectMessages: true,
          bot: { select: { name: true } },
        },
        orderBy: { createdAt: "asc" },
      }),
    );
    return rows.map((row) => this.summary(row));
  }

  /** A connection as its holder sees it, with the choices this chat app gives them. */
  private summary(row: {
    id: string;
    provider: string;
    workspaceName: string;
    botId: string;
    answersDirectMessages: boolean;
    bot: { name: string };
  }): MessagingInstallationSummary {
    return {
      id: row.id,
      provider: row.provider,
      workspaceName: row.workspaceName,
      botId: row.botId,
      botName: row.bot.name,
      ...(this.served.sharedCredential ? { botChangeable: true } : {}),
      ...(this.served.directWorkspaces ? { answersDirectMessages: row.answersDirectMessages } : {}),
    };
  }

  /** A teammate's workspace in this space accepts the user's DM link; their own rows link directly. */
  async canLinkPersonalMessages(actor: Actor): Promise<boolean> {
    return runAsSystem("check space messaging link availability", async () => {
      const candidates = await this.prisma.messagingInstallation.findMany({
        where: {
          provider: this.provider.provider,
          spaceId: actor.spaceId,
          userId: { not: actor.userId },
          space: { memberships: { some: { userId: actor.userId } } },
        },
        select: { id: true },
      });
      for (const { id } of candidates) {
        if (await this.activeRow({ id })) return true;
      }
      return false;
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await runAsSystem("disconnect a user's messaging workspace", async () => {
      const installation = await this.prisma.messagingInstallation.findFirst({
        where: { id, provider: this.provider.provider, userId: actor.userId },
      });
      if (installation) await this.removeOwned(installation);
    });
  }

  /**
   * Moves a connection its holder has to another of their bots in its Space. A room belongs to the
   * bot it was created for, so the connection takes a new id and the workspace's rooms start
   * again under it; everything else it holds stays. Undefined when this chat app has no such
   * connection of theirs.
   */
  async setBot(
    actor: Actor,
    id: string,
    botId: string,
  ): Promise<MessagingInstallationSummary | undefined> {
    return runAsSystem("change a messaging workspace's bot", async () => {
      const held = await this.prisma.messagingInstallation.findFirst({
        where: { id, provider: this.provider.provider, userId: actor.userId },
      });
      if (!held) return undefined;
      if (!this.served.sharedCredential)
        throw new ClientError("BAD_REQUEST", "This connection's bot cannot be changed.");
      await this.requireConnector(held);
      const bot = await this.prisma.bot.findFirst({
        where: { id: botId, spaceId: held.spaceId, userId: held.userId, archivedAt: null },
        select: { id: true, name: true },
      });
      if (!bot) throw new ClientError("NOT_FOUND", "Bot not found");
      if (bot.id === held.botId) return this.summary({ ...held, bot });
      // The sealed value is bound to the record id, so it moves with it.
      const moved = randomBytes(16).toString("hex");
      const sealed = await this.secrets.put(
        await this.secrets.load(held.ciphertext, held.id),
        {
          operationId: moved,
          traceId: moved,
          spaceId: held.spaceId,
          userId: held.userId,
          signal: AbortSignal.timeout(10_000),
        },
        { recordId: moved },
      );
      const left = credential(held.id, held.ciphertext);
      try {
        await this.prisma.$transaction(async (tx) => {
          // One write, comparing what was read: a disconnect, a takeover or a second change in
          // between is not undone, and the workspace is never without its connection.
          const updated = await tx.messagingInstallation.updateMany({
            where: {
              id: held.id,
              spaceId: held.spaceId,
              userId: held.userId,
              botId: held.botId,
              ciphertext: held.ciphertext,
            },
            data: { id: moved, botId: bot.id, ciphertext: sealed.ciphertext },
          });
          if (updated.count !== 1) throw new ClientError("CONFLICT", CHANGED);
          await savedSecretIn(this.cleanup, tx, sealed.ciphertext);
          await recordSecretCleanup(this.cleanup, tx, left);
        });
      } catch (error) {
        await cleanUpUnsavedSecret(this.cleanup, credential(moved, sealed.ciphertext));
        throw error;
      }
      await finishSecretCleanup(this.cleanup, left);
      return this.summary({ ...held, id: moved, botId: bot.id, bot });
    });
  }

  /**
   * Sets whether a connection's bot answers people in the workspace who linked none of their own.
   * False when this chat app has no such connection of this person's.
   */
  async setDirectMessages(actor: Actor, id: string, enabled: boolean): Promise<boolean> {
    return runAsSystem("set a messaging workspace's direct messages", async () => {
      const held = { id, provider: this.provider.provider, userId: actor.userId };
      if (!this.served.directWorkspaces) {
        if (await this.prisma.messagingInstallation.count({ where: held }))
          throw new ClientError("BAD_REQUEST", "This connection has no such choice.");
        return false;
      }
      if (enabled) {
        const row = await this.prisma.messagingInstallation.findFirst({
          where: held,
          select: { spaceId: true, userId: true },
        });
        if (!row) return false;
        await this.requireConnector(row);
      }
      const updated = await this.prisma.messagingInstallation.updateMany({
        where: held,
        data: { answersDirectMessages: enabled },
      });
      return updated.count === 1;
    });
  }

  async removeForBot(bot: { id: string; spaceId: string; userId: string }): Promise<void> {
    await runAsSystem("disconnect deleted bot messaging installations", async () => {
      const installations = await this.prisma.messagingInstallation.findMany({
        where: {
          provider: this.provider.provider,
          botId: bot.id,
          spaceId: bot.spaceId,
          userId: bot.userId,
        },
      });
      for (const installation of installations) await this.removeOwned(installation);
    });
  }

  async targets(): Promise<Array<{ id: string; botId: string; workspaceId: string }>> {
    return runAsSystem("resume installed messaging conversations", () =>
      this.prisma.messagingInstallation.findMany({
        where: { provider: this.provider.provider, bot: { archivedAt: null } },
        select: { id: true, botId: true, workspaceId: true },
      }),
    );
  }

  private async removeOwned(installation: OwnedInstallation & { workspaceId: string }) {
    await this.prisma.$transaction(async (tx) => {
      if (!(await this.dropIn(tx, installation))) throw new ClientError("CONFLICT", CHANGED);
    });
    await this.endOnPlatform(installation.workspaceId);
    await finishSecretCleanup(this.cleanup, credential(installation.id, installation.ciphertext));
  }

  /**
   * Ends a connection inside a transaction, with the direct messages linked through it and the
   * backup that cleans up its sealed value. False, with nothing to commit, when the connection is
   * no longer as it was read.
   */
  private async dropIn(
    tx: Prisma.TransactionClient,
    installation: OwnedInstallation,
  ): Promise<boolean> {
    await tx.messagingIdentity.deleteMany({
      where: {
        spaceId: installation.spaceId,
        provider: installation.provider,
        dmThreadId: { startsWith: `${installation.provider}~${installation.id}:` },
      },
    });
    const result = await tx.messagingInstallation.deleteMany({
      where: {
        id: installation.id,
        spaceId: installation.spaceId,
        userId: installation.userId,
        ciphertext: installation.ciphertext,
      },
    });
    if (result.count !== 1) return false;
    await recordSecretCleanup(
      this.cleanup,
      tx,
      credential(installation.id, installation.ciphertext),
    );
    return true;
  }

  /**
   * Tells a chat app with a side of its own to end that a connection is removed. It is told now
   * and not from a job, which could end a connection the person has since made again. The
   * removal has committed, so a chat app that cannot be told is only logged.
   */
  private async endOnPlatform(workspaceId: string): Promise<void> {
    const disconnect = this.provider.disconnect?.bind(this.provider);
    if (!disconnect) return;
    const signal = deadlineSignal(DISCONNECT_TIMEOUT_MS);
    await bestEffort(
      `end a removed ${this.provider.provider} connection on the platform`,
      withAbort(
        retry(() => disconnect(workspaceId, signal), { attempts: 3, signal }),
        signal,
      ),
    );
  }

  async isActive(id: string): Promise<boolean> {
    return runAsSystem("check messaging workspace membership", async () =>
      Boolean(await this.activeRow({ id })),
    );
  }

  /**
   * The active connection of a workspace, without its credential: who answers its rooms. Read for
   * every room message of a platform the deployment's own registration serves.
   */
  activeWorkspace(workspaceId: string): Promise<{
    id: string;
    workspaceId: string;
    spaceId: string;
    botId: string;
    answersDirectMessages: boolean;
  } | null> {
    return runAsSystem("find the connection that answers a workspace's rooms", async () => {
      const row = await this.activeRow({
        provider_workspaceId: { provider: this.provider.provider, workspaceId },
      });
      return (
        row && {
          id: row.id,
          workspaceId: row.workspaceId,
          spaceId: row.spaceId,
          botId: row.botId,
          answersDirectMessages: row.answersDirectMessages,
        }
      );
    });
  }

  get(provider: string, workspaceId: string) {
    return this.load({ provider_workspaceId: { provider, workspaceId } });
  }

  async removeWorkspace(provider: string, workspaceId: string): Promise<void> {
    await runAsSystem("remove uninstalled messaging workspace", async () => {
      const installation = await this.prisma.messagingInstallation.findUnique({
        where: { provider_workspaceId: { provider, workspaceId } },
      });
      if (installation) await this.removeOwned(installation);
    });
  }

  getById(id: string) {
    return this.load({ id });
  }

  private async load(
    where: { id: string } | { provider_workspaceId: { provider: string; workspaceId: string } },
  ): Promise<MessagingInstallation | null> {
    return runAsSystem("resolve verified messaging installation", async () => {
      const row = await this.activeRow(where);
      if (!row) return null;
      const { ciphertext, ...installation } = row;
      return { ...installation, credential: await this.secrets.load(ciphertext, row.id) };
    });
  }

  private async activeRow(
    where: { id: string } | { provider_workspaceId: { provider: string; workspaceId: string } },
  ) {
    const row = await this.prisma.messagingInstallation.findUnique({ where });
    // Another chat app's workspace is not this one's to answer for.
    if (!row || row.provider !== this.provider.provider) return null;
    const [bot, member] = await Promise.all([
      this.prisma.bot.findFirst({
        where: { id: row.botId, spaceId: row.spaceId, userId: row.userId, archivedAt: null },
        select: { id: true },
      }),
      this.prisma.spaceMember.findFirst({
        where: { spaceId: row.spaceId, userId: row.userId },
        select: { id: true },
      }),
    ]);
    return bot && member ? row : null;
  }
}

type OwnedInstallation = {
  id: string;
  provider: string;
  spaceId: string;
  userId: string;
  ciphertext: string;
};

function credential(installationId: string, ref: string): SecretCleanup {
  return { kind: "messaging_installation", recordId: installationId, ref };
}
