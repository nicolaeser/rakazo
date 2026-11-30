import type { MessagingSurface, SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it } from "vitest";
import { fakeCleanupJobs } from "../secrets/secret-cleanup.test-support.js";
import { InstalledMessagingSurface } from "./installed-messaging-surface.js";
import type { ServerAdmins, WorkspaceMessagingConfig } from "./messaging-composition.js";
import { installedMessaging, servedByWorkspaceInstalls } from "./messaging-composition.js";

const slack = {
  slackClientId: "fake-client",
  slackClientSecret: "fake-client-secret",
  slackSigningSecret: "fake-signing-secret",
};
const teams = {
  teamsWorkspaceInstall: "true",
  teamsAppId: "33333333-3333-4333-8333-333333333333",
  teamsAppPassword: "fake-app-password",
  teamsAppTenantId: "11111111-1111-4111-8111-111111111111",
};
const discord = {
  discordBotToken: "fake-bot-token",
  discordApplicationId: "100000000000000009",
  discordClientSecret: "fake-client-secret",
};
const apiUrl = "https://api.example.test";

/** The deployment's own surface, with Teams and Discord mounted on it as their settings do. */
const deployment = {
  platforms: () =>
    ["teams", "discord"].map((provider) => ({
      provider,
      capabilities: { direct: true, groups: true },
    })),
} as unknown as MessagingSurface;

function compose(
  config: WorkspaceMessagingConfig,
  fallback: MessagingSurface | undefined,
  serverAdmins?: ServerAdmins,
) {
  return installedMessaging(
    {} as PrismaClient,
    {} as SecretStore,
    config,
    fallback,
    fakeCleanupJobs().jobs,
    serverAdmins,
  );
}

describe("installedMessaging", () => {
  it("connects no workspaces without their settings, and leaves the deployment's surface as it is", () => {
    // The Teams settings alone, flag off, are the direct-message platform of before.
    const { teamsWorkspaceInstall: _, ...directOnly } = teams;
    // The Discord bot's own settings, without the client secret, are the same.
    const { discordClientSecret: __, ...botOnly } = discord;
    for (const config of [
      { apiUrl },
      { apiUrl, ...directOnly, teamsWorkspaceInstall: "false" },
      { apiUrl, ...botOnly },
    ])
      expect(compose(config, deployment)).toEqual({
        messaging: deployment,
        installations: undefined,
      });
  });

  it("gives workspaces that install with their own credential a surface of their own", () => {
    const { messaging, installations } = compose({ apiUrl, ...slack }, deployment);
    expect(messaging).toBeInstanceOf(InstalledMessagingSurface);
    expect(installations?.connectable()).toEqual([
      { provider: "slack", directMessages: "workspace" },
    ]);
  });

  it.each([
    ["organizations", "teams", teams],
    ["servers", "discord", discord],
  ])("keeps %s on the deployment's own surface", (_, provider, settings) => {
    const { messaging, installations } = compose({ apiUrl, ...settings }, deployment);
    expect(messaging).toBe(deployment);
    expect(installations?.connectable()).toEqual([{ provider, directMessages: "personal" }]);
  });

  it("offers the app that installs first when both connect workspaces", () => {
    const { messaging, installations } = compose({ apiUrl, ...slack, ...teams }, deployment);
    expect(messaging).toBeInstanceOf(InstalledMessagingSurface);
    expect(installations?.connectable().map(({ provider }) => provider)).toEqual([
      "slack",
      "teams",
    ]);
  });

  it("offers the apps the deployment's own surface serves in the order they were added", () => {
    const { installations } = compose({ apiUrl, ...teams, ...discord }, deployment);
    expect(installations?.connectable().map(({ provider }) => provider)).toEqual([
      "teams",
      "discord",
    ]);
  });

  it("warns once when only a server admin could connect anything and none is named", () => {
    const sink = createTestSink();
    const previous = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const admins = (named: boolean) => ({ named, includes: async () => false });
    try {
      // Other organizations may sign in, an admin is named, or nobody connects in this process.
      compose({ apiUrl, ...teams, teamsAppType: "MultiTenant" }, deployment, admins(false));
      compose({ apiUrl, ...teams }, deployment, admins(true));
      compose({ apiUrl, ...teams }, deployment);
      expect(sink.events).toEqual([]);
      compose({ apiUrl, ...teams }, deployment, admins(false));
      expect(sink.events).toMatchObject([{ level: "warn" }]);
    } finally {
      installLogger(previous);
    }
  });

  it.each([
    ["organization", teams],
    ["server", discord],
  ])(
    "offers no %s connection while the deployment's surface does not serve the app",
    (_, settings) => {
      expect(compose({ apiUrl, ...settings }, undefined).installations).toBeUndefined();
    },
  );

  it.each([
    ["client secret", { ...slack, slackClientSecret: undefined }],
    ["client ID", { ...slack, slackClientId: undefined }],
    ["signing secret", { ...slack, slackSigningSecret: undefined }],
    ["API_URL", { ...slack, apiUrl: undefined }],
  ])("refuses to start with workspace installs missing the %s", (_, config) => {
    expect(() => compose({ apiUrl, ...config }, deployment)).toThrow(
      "Slack workspace installs require",
    );
  });

  it.each([
    ["app ID", { ...teams, teamsAppId: undefined }],
    ["app password", { ...teams, teamsAppPassword: undefined }],
    ["tenant ID", { ...teams, teamsAppTenantId: undefined }],
    ["API_URL", { ...teams, apiUrl: undefined }],
  ])("refuses to start with organization connections missing the %s", (_, config) => {
    expect(() => compose({ apiUrl, ...config }, deployment)).toThrow(
      "Teams workspace connections require",
    );
  });

  it.each([
    ["bot token", { ...discord, discordBotToken: undefined }],
    ["application ID", { ...discord, discordApplicationId: undefined }],
    ["API_URL", { ...discord, apiUrl: undefined }],
  ])("refuses to start with server connections missing the %s", (_, config) => {
    expect(() => compose({ apiUrl, ...config }, deployment)).toThrow(
      "Discord server connections require",
    );
  });
});

it("moves the deployment's own mount aside only for an app workspaces install themselves", () => {
  expect(servedByWorkspaceInstalls("slack", slack)).toBe(true);
  expect(servedByWorkspaceInstalls("slack", {})).toBe(false);
  expect(servedByWorkspaceInstalls("teams", slack)).toBe(false);
});
