import { ClientError } from "@rakazo/core";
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
 * The person cannot finish this workspace connection as asked, and its message tells them why in
 * words they can act on: the sign-in expired or was used, they may not connect the workspace, or
 * someone else holds it. Any other failure to finish one is a fault.
 */
export class MessagingInstallRefusedError extends ClientError {
  constructor(kind: "BAD_REQUEST" | "FORBIDDEN" | "CONFLICT", message: string) {
    super(kind, message);
    this.name = "MessagingInstallRefusedError";
  }

  /** The sign-in cannot finish any more: it expired, was used, or someone else started it. */
  static expired(): MessagingInstallRefusedError {
    return new MessagingInstallRefusedError("BAD_REQUEST", "This sign-in expired. Start it again.");
  }
}

/**
 * Proves who may connect a workspace and names it. Vendor sign-in and credential translation stay
 * in adapters.
 */
export interface MessagingWorkspaceAuthorizer {
  provider: string;
  /**
   * Its sign-in shows only that the person belongs to the workspace, not that they administer it.
   * Where the deployment's one registration serves every workspace, only a server admin then
   * connects one.
   */
  signInProvesMembershipOnly?: boolean;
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
