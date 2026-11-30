import type { MessagingSurface, SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import { TeamsWorkspaceAuthorizer } from "../providers/messaging/teams/teams-workspace-authorizer.js";
import type { SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import { InstalledMessagingSurface } from "./installed-messaging-surface.js";
import type { ServerAdminLookup } from "./messaging-installations.js";
import { MessagingInstallations } from "./messaging-installations.js";
import type { MessagingEnvironmentValues } from "./messaging-platforms.js";
import type { MessagingWorkspaceProvider } from "./messaging-workspaces.js";
import { MessagingWorkspaces } from "./messaging-workspaces.js";

/** The settings that let people connect their own workspaces, beside each platform's own. */
export type WorkspaceMessagingConfig = Pick<
  MessagingEnvironmentValues,
  | "apiUrl"
  | "slackSigningSecret"
  | "teamsAppId"
  | "teamsAppPassword"
  | "teamsAppTenantId"
  | "teamsAppType"
  | "teamsWorkspaceInstall"
> & { slackClientId?: string | undefined; slackClientSecret?: string | undefined };

/**
 * Whether workspaces install this chat app with credentials of their own. The deployment's own
 * mount of it then steps aside: an installed workspace's surface serves it instead.
 */
export function servedByWorkspaceInstalls(
  provider: string,
  config: Pick<WorkspaceMessagingConfig, "slackClientId">,
): boolean {
  return provider === "slack" && Boolean(config.slackClientId);
}

function callbackUrl(provider: string, apiUrl: string): string {
  return new URL(`/api/v1/messaging/install/${provider}/callback`, apiUrl).toString();
}

function slackInstalls(config: WorkspaceMessagingConfig): SlackInstallProvider | undefined {
  if (!config.slackClientId && !config.slackClientSecret) return undefined;
  if (
    !config.slackClientId ||
    !config.slackClientSecret ||
    !config.slackSigningSecret ||
    !config.apiUrl
  )
    throw new Error(
      "Slack workspace installs require client ID, client secret, signing secret and API_URL",
    );
  return new SlackInstallProvider({
    clientId: config.slackClientId,
    clientSecret: config.slackClientSecret,
    signingSecret: config.slackSigningSecret,
    redirectUri: callbackUrl("slack", config.apiUrl),
  });
}

function teamsConnections(config: WorkspaceMessagingConfig): TeamsWorkspaceAuthorizer | undefined {
  if (config.teamsWorkspaceInstall?.toLowerCase() !== "true") return undefined;
  if (!config.teamsAppId || !config.teamsAppPassword || !config.teamsAppTenantId || !config.apiUrl)
    throw new Error(
      "Teams workspace connections require app ID, app password, tenant ID and API_URL",
    );
  return new TeamsWorkspaceAuthorizer({
    appId: config.teamsAppId,
    appPassword: config.teamsAppPassword,
    tenantId: config.teamsAppTenantId,
    appType: config.teamsAppType,
    redirectUri: callbackUrl("teams", config.apiUrl),
  });
}

/** The deployment's server admins, given by the process where people connect workspaces. */
export type ServerAdmins = {
  /** Whether the operator named any. */
  named: boolean;
  includes: ServerAdminLookup;
};

/**
 * The messaging surface with every chat app whose workspaces people connect, and those
 * connections. `fallback` is the deployment's own surface. Without `serverAdmins` nobody is a
 * server admin, as in a process where nobody connects a workspace.
 */
export function installedMessaging(
  prisma: PrismaClient,
  secrets: SecretStore,
  config: WorkspaceMessagingConfig,
  fallback: MessagingSurface | undefined,
  cleanupJobs: SecretCleanupDeps["jobs"],
  serverAdmins?: ServerAdmins,
): { messaging: MessagingSurface | undefined; installations: MessagingWorkspaces | undefined } {
  const slack = slackInstalls(config);
  const teams = teamsConnections(config);
  const providers: MessagingWorkspaceProvider[] = [];
  let messaging = fallback;
  if (slack) {
    const installations = new MessagingInstallations(prisma, secrets, slack, cleanupJobs);
    messaging = new InstalledMessagingSurface(installations, slack, fallback);
    providers.push({ installations, sharedCredential: false, directWorkspaces: false });
  }
  // One registration serves every organization, on the deployment's own surface: without that
  // surface a connection would answer nothing, so none is offered.
  const teamsPlatform =
    teams && fallback?.platforms().find((platform) => platform.provider === teams.provider);
  if (teams && teamsPlatform) {
    if (teams.homeWorkspaceOnly && serverAdmins && !serverAdmins.named)
      getLogger().warn(
        "No server admin is named, so nobody can connect the registration's own organization",
        { provider: teams.provider },
      );
    const served = {
      sharedCredential: true,
      directWorkspaces: Boolean(teamsPlatform.capabilities.directWorkspaces),
    };
    providers.push({
      installations: new MessagingInstallations(prisma, secrets, teams, cleanupJobs, {
        ...served,
        homeWorkspaceId: teamsPlatform.homeWorkspaceId,
        isServerAdmin: serverAdmins?.includes,
      }),
      ...served,
    });
  }
  return {
    messaging,
    installations: providers.length ? new MessagingWorkspaces(prisma, providers) : undefined,
  };
}
