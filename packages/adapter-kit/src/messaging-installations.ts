import type { MessagingSurface } from "./interfaces.js";
import type { MessagingPlatformDescriptor } from "./types.js";

/** A verified external workspace belongs to exactly one Rakazo space. */
export interface MessagingInstallation {
  id: string;
  provider: string;
  workspaceId: string;
  workspaceName: string;
  spaceId: string;
  userId: string;
  botId: string;
  credential: string;
}

export interface MessagingInstallationStore {
  get(provider: string, workspaceId: string): Promise<MessagingInstallation | null>;
  removeWorkspace(provider: string, workspaceId: string): Promise<void>;
  getById(id: string): Promise<MessagingInstallation | null>;
}

/**
 * The person cannot finish this workspace install as asked: the link is wrong, expired or already
 * used, or the workspace belongs elsewhere. Any other failure to finish one is a fault.
 */
export class MessagingInstallRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessagingInstallRefusedError";
  }
}

/**
 * Proves who may connect a workspace and names it. Vendor sign-in and credential translation stay
 * in adapters.
 */
export interface MessagingWorkspaceAuthorizer {
  provider: string;
  /**
   * Its sign-in only ever returns the registration's own workspace, so who may connect anything
   * here is known before anyone signs in.
   */
  homeWorkspaceOnly?: boolean;
  authorizeUrl(state: string): string;
  /**
   * `ownerId` is the workspace user who authorized the connection, when the platform names them
   * as room messages do. Throws `MessagingInstallRefusedError` when the platform refuses the code
   * for a reason the person can act on.
   */
  exchange(code: string): Promise<{
    workspaceId: string;
    workspaceName: string;
    credential: string;
    ownerId?: string;
  }>;
  /**
   * Ends the platform's own side of a connection that was just removed, on a platform where it
   * would otherwise go on: a bot that stays in a workspace whose rooms nothing answers any more.
   * Called once the removal has committed. A side that is already gone counts as ended, and
   * `signal` ends the wait.
   */
  disconnect?(workspaceId: string, signal: AbortSignal): Promise<void>;
}

/** A platform each workspace installs with a credential of its own, served on its own surface. */
export interface MessagingInstallProvider
  extends MessagingWorkspaceAuthorizer,
    MessagingPlatformDescriptor {
  parseWebhook(
    request: Request,
  ): Promise<{ request: Request; workspaceId?: string; challenge?: string; uninstalled?: boolean }>;
  surface(credential: string): MessagingSurface;
}
