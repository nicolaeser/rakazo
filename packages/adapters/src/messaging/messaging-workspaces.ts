import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import type {
  Actor,
  MessagingConnectableProvider,
  MessagingInstallationSummary,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { credentialDigest } from "../secrets/credential-digest.js";
import { installationOfRoomKey, installationRoomKey } from "./installation-room-key.js";
import type {
  MessagingInstallations,
  MessagingWorkspaceServing,
} from "./messaging-installations.js";

/** One chat app's connections and how the deployment serves them, as their store was built. */
export type MessagingWorkspaceProvider = MessagingWorkspaceServing & {
  installations: MessagingInstallations;
};

/** The workspaces people connected, across every chat app that connects one. */
export class MessagingWorkspaces {
  /** `providers` in the order they are offered; the first answers a request that names none. */
  constructor(
    private readonly prisma: PrismaClient,
    private readonly providers: readonly MessagingWorkspaceProvider[],
  ) {}

  /** The chat apps whose workspaces connect here, and how each one's direct messages reach a bot. */
  connectable(): Array<Pick<MessagingConnectableProvider, "provider" | "directMessages">> {
    return this.providers.map(({ installations, sharedCredential }) => ({
      provider: installations.provider.provider,
      directMessages: sharedCredential ? "personal" : "workspace",
    }));
  }

  /**
   * `connectable`, with whether this person can link their own direct messages on each and
   * connect a workspace of it from their open Space.
   */
  status(actor: Actor): Promise<MessagingConnectableProvider[]> {
    return Promise.all(
      this.providers.map(async ({ installations, sharedCredential }) => ({
        provider: installations.provider.provider,
        directMessages: sharedCredential ? ("personal" as const) : ("workspace" as const),
        // Personal direct messages link with a code whether or not a workspace is connected.
        personalLinkAvailable:
          sharedCredential || (await installations.canLinkPersonalMessages(actor)),
        canConnect: await installations.canConnect(actor),
      })),
    );
  }

  async list(actor: Actor): Promise<MessagingInstallationSummary[]> {
    const lists = await Promise.all(
      this.providers.map(({ installations }) => installations.list(actor)),
    );
    return lists.flat();
  }

  /** The sign-in page of the named chat app, or of the first one when none is named. */
  async start(actor: Actor, options: { provider?: string; botId?: string } = {}): Promise<string> {
    const chosen = options.provider ? this.find(options.provider) : this.providers[0];
    if (!chosen) throw new ClientError("BAD_REQUEST", "This chat app connects no workspaces here.");
    return chosen.installations.start(actor, options.botId);
  }

  /** Finishes with the chat app the sign-in was started for; the caller never names it. */
  async complete(actor: Actor, state: string, code: string): Promise<void> {
    const session = await runAsSystem("find the chat app of a workspace sign-in", () =>
      this.prisma.messagingInstallSession.findUnique({
        where: { id: credentialDigest(state) },
        select: { provider: true },
      }),
    );
    const started = session && this.find(session.provider);
    if (!started) throw new MessagingInstallRefusedError("Authorization expired");
    await started.installations.complete(actor, state, code);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    for (const { installations } of this.providers) await installations.remove(actor, id);
  }

  async removeForBot(bot: { id: string; spaceId: string; userId: string }): Promise<void> {
    for (const { installations } of this.providers) await installations.removeForBot(bot);
  }

  /**
   * The platform removed the deployment's own bot from a workspace, so nothing there reaches it
   * any more and the connection that had it answer the workspace's rooms ends. Anyone who adds
   * the bot again connects the workspace anew. A workspace with a credential of its own is told
   * apart by its own surface instead.
   */
  async removeWorkspace(provider: string, workspaceId: string): Promise<void> {
    const served = this.find(provider);
    if (served?.sharedCredential) await served.installations.removeWorkspace(provider, workspaceId);
  }

  /** Moves a connection to another of its holder's bots; it comes back under a new id. */
  async setBot(actor: Actor, id: string, botId: string): Promise<MessagingInstallationSummary> {
    for (const { installations } of this.providers) {
      const moved = await installations.setBot(actor, id, botId);
      if (moved) return moved;
    }
    throw new ClientError("NOT_FOUND", "Connection not found");
  }

  /** Sets whether a connection's bot answers people in the workspace who linked none of their own. */
  async setDirectMessages(actor: Actor, id: string, enabled: boolean): Promise<void> {
    for (const { installations } of this.providers)
      if (await installations.setDirectMessages(actor, id, enabled)) return;
    throw new ClientError("NOT_FOUND", "Connection not found");
  }

  async isActive(id: string): Promise<boolean> {
    for (const { installations } of this.providers)
      if (await installations.isActive(id)) return true;
    return false;
  }

  /**
   * A room message of a workspace connected on the deployment's own registration, addressed to
   * that connection's bot as an installed workspace's surface addresses its own. Its sender,
   * handle and thread stay as the deployment's surface gave them. Null for any other message.
   */
  async routeRoom(event: MessagingInboundMessage): Promise<MessagingInboundMessage | null> {
    if (event.isDirect || !event.workspaceId || event.installationBotId) return null;
    const served = this.find(event.provider);
    if (!served?.sharedCredential) return null;
    const connection = await served.installations.activeWorkspace(event.workspaceId);
    if (!connection) return null;
    return {
      ...event,
      installationId: connection.id,
      installationSpaceId: connection.spaceId,
      installationBotId: connection.botId,
      conversationKey: installationRoomKey(connection.id, event.conversationKey ?? event.threadId),
    };
  }

  /**
   * A direct message from someone who linked no bot of their own, addressed to the bot their
   * workspace's connection answers such people with. Each person has one conversation with it,
   * filed under the connection as its rooms are, so it ends with the connection as they do. Null
   * when the workspace has no connection set to answer them.
   */
  async routeDirect(event: MessagingInboundMessage): Promise<MessagingInboundMessage | null> {
    if (!event.isDirect || !event.workspaceId || event.installationBotId) return null;
    const served = this.find(event.provider);
    if (!served?.sharedCredential || !served.directWorkspaces) return null;
    const connection = await served.installations.activeWorkspace(event.workspaceId);
    if (!connection?.answersDirectMessages) return null;
    return {
      ...event,
      installationId: connection.id,
      installationSpaceId: connection.spaceId,
      installationBotId: connection.botId,
      conversationKey: installationRoomKey(connection.id, event.from),
    };
  }

  /**
   * Whether a room still has the connection it is filed under. Asked before an answer goes to a
   * room on the deployment's own registration, where nothing else stops one once the connection
   * is gone. A workspace with a credential of its own is refused by its own surface instead.
   */
  async answersRoom(room: { provider: string; externalKey: string }): Promise<boolean> {
    const served = this.find(room.provider);
    if (!served?.sharedCredential) return true;
    const connection = installationOfRoomKey(room.externalKey);
    return !connection || served.installations.isActive(connection);
  }

  private find(provider: string): MessagingWorkspaceProvider | undefined {
    return this.providers.find(({ installations }) => installations.provider.provider === provider);
  }
}
