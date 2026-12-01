import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test.afterEach(async ({ page }) => {
  // Not "wait": a refresh still in flight when the assertions finish can be aborted by the page,
  // and its handler's fulfill() then fails on a route that is already handled.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/**
 * The messaging surface is env-gated off in E2E (no platform credentials),
 * so the surface RPCs are fulfilled with fixture data. The screen itself —
 * navigation from account settings, layout, and both action lists — renders
 * exactly as it would against a live deployment.
 */
test("messaging settings show linked chat apps, channels, connections, and team conversations", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/messaging/installations/list", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          available: true,
          installations: [
            {
              id: "install-test",
              provider: "slack",
              workspaceName: "Example workspace",
              botId: "bot-1",
            },
          ],
        },
      }),
    }),
  );
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          enabled: true,
          providers: ["sendblue", "slack", "whatsapp", "telegram", "telegram-work", "lark"],
          addresses: { sendblue: "+15550001111" },
          openSignup: false,
          identities: [
            {
              id: "mi-1",
              provider: "whatsapp",
              address: "+15551230001",
              botId: "bot-1",
              botName: "Chief",
            },
            {
              id: "mi-2",
              provider: "telegram-work",
              address: "424242",
              botId: "bot-archived",
              botName: "Lead",
            },
          ],
        },
      }),
    }),
  );
  await page.route("**/rpc/messaging/link/start", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: { code: "ABCD-2345", expiresAt: new Date(Date.now() + 600_000).toISOString() },
      }),
    }),
  );
  await page.route("**/rpc/messaging/channels/list", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: [
          {
            id: "cm1",
            channelId: "ch1",
            identityId: "mi-1",
            provider: "sendblue",
            name: "Family",
            status: "invited",
            memberCount: 3,
          },
        ],
      }),
    }),
  );
  await page.route("**/rpc/messaging/connections/list", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: [
          {
            id: "cn1",
            botId: "bot-1",
            peerBotName: "Assistant",
            peerOwnerLabel: "Dana",
            status: "pending",
            incoming: true,
          },
        ],
      }),
    }),
  );

  await page.route("**/rpc/externalConversations/updatePolicy", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          teamChatAmbientEnabled: true,
          teamChatRules: "Reply when asked about launch.",
          automatedSenderPolicies: {
            B_GITHUB: { name: "GitHub", mode: "rollup", rollupHours: 6 },
          },
        },
      }),
    }),
  );

  await page.route("**/rpc/spaces/list", async (route) => {
    const response = await route.fetch();
    const payload = (await response.json()) as {
      json?: {
        current?: {
          id: string;
          bots: Array<{ id: string }>;
          externalConversations?: unknown[];
        };
        spaces?: Array<{ id: string; externalConversations?: unknown[] }>;
      };
    };
    const current = payload.json?.current;
    const botId = current?.bots[0]?.id;
    if (current && botId) {
      const conversation = {
        id: "clexternal000000000000001",
        spaceId: current.id,
        botId,
        provider: "slack",
        displayName: "#launch",
        participantNames: ["Ada", "Grace"],
        teamChatAmbientEnabled: null,
        teamChatRules: null,
        automatedSenderPolicies: {
          B_GITHUB: { name: "GitHub", mode: "ignore" },
        },
        automatedSenders: [{ id: "B_GITHUB", name: "GitHub" }],
        threadId: "clthread00000000000000001",
        preview: "Ship Friday?",
        unread: false,
        updatedAt: new Date().toISOString(),
      };
      current.externalConversations = [conversation];
      for (const space of payload.json?.spaces ?? []) {
        if (space.id === current.id) space.externalConversations = [conversation];
      }
    }
    await route.fulfill({
      status: response.status(),
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });

  const stamp = Date.now();
  const userName = `Messenger ${stamp}`;
  await signup(page, `messaging-${stamp}@rakazo.test`, "password12", userName);
  await completeOnboarding(page);
  await page.route("**/rpc/bots/list", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    // Keep the onboarding bot used by the team-conversation fixture.
    payload.json.push({ ...payload.json[0], id: "bot-2", name: "Lead" });
    await route.fulfill({
      response,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });

  await page.getByRole("button", { name: new RegExp(userName) }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByTestId("user-settings");
  await settings.getByTestId("settings-nav-messaging").click();

  const messagingSettings = page.getByTestId("messaging-settings");
  await expect(messagingSettings).toBeVisible();
  // One row per chat app: connected ones say which account and bot, the rest offer Connect.
  await expect(messagingSettings.getByText("Example workspace", { exact: false })).toBeVisible();
  await expect(messagingSettings.getByText("+15551230001, Chief")).toBeVisible();
  await expect(messagingSettings.getByText("424242, Lead")).toBeVisible();
  // Each request says what it asks: a group the bot was added to, or another person's bot.
  await expect(messagingSettings.getByText("Chief was invited to Family")).toBeVisible();
  await expect(messagingSettings.getByText("iMessage group")).toBeVisible();
  await expect(
    messagingSettings.getByText("Dana's Assistant wants to connect to Chief"),
  ).toBeVisible();
  await expect(messagingSettings.getByRole("button", { name: "Allow" })).toHaveCount(2);
  await expect(messagingSettings.getByRole("button", { name: "Connect Feishu" })).toBeEnabled();
  await expect(messagingSettings.getByRole("button", { name: "Connect WhatsApp" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "messaging-slack-workspace");
  // A connected row keeps its actions in one menu.
  await messagingSettings.getByRole("button", { name: "Options for WhatsApp" }).click();
  await expect(page.getByRole("menuitem", { name: "Unlink", exact: true })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Change bot", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("menuitem", { name: "Lead", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-connected-menu");
  // The first Escape closes only the bot list, the second the menu.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: "Unlink", exact: true })).toHaveCount(0);
  // With several bots, Connect asks which one the chat app talks to.
  await messagingSettings.getByRole("button", { name: "Connect iMessage" }).click();
  await expect(page.getByRole("menuitem", { name: "Lead", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-connect-bot-menu");
  await page.getByRole("menuitem", { name: "Lead", exact: true }).click();
  await expect(page.getByTestId("messaging-link-code")).toContainText("ABCD-2345");
  await expect(page.getByTestId("messaging-link-code")).toContainText("+15550001111");
  await captureScreenshot(page, testInfo, "messaging-link-code");

  await expect(messagingSettings.getByRole("heading", { name: "Conversations" })).toBeVisible();
  await expect(messagingSettings.getByText("#launch")).toBeVisible();
  await messagingSettings.getByRole("button", { name: "Settings", exact: true }).click();
  const conversationSettings = page.getByTestId("external-conversation-settings");
  await expect(conversationSettings).toBeVisible();
  await expect(conversationSettings.getByText("Replies to")).toBeVisible();
  await expect(conversationSettings.getByText("Instructions for this room")).toBeVisible();
  await expect(conversationSettings.getByText("GitHub")).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-team-conversation-settings");
  await settings.getByTestId("settings-nav-general").click();
  await settings.getByTestId("ui-locale-select").click();
  await page.getByRole("option", { name: "한국어", exact: true }).click();
  await expect(settings.getByTestId("settings-nav-messaging")).toHaveText("메시징");
  await settings.getByTestId("settings-nav-messaging").click();

  await expect(messagingSettings).toBeVisible();
  await expect(messagingSettings.getByText("+15551230001, Chief")).toBeVisible();
  await expect(messagingSettings.getByText("424242, Lead")).toBeVisible();
  // The request sentences follow the new language too.
  await expect(messagingSettings.getByText("Chief이(가) Family에 초대되었습니다")).toBeVisible();
  await expect(
    messagingSettings.getByText("Dana님의 Assistant이(가) Chief에 연결하려고 합니다"),
  ).toBeVisible();
  await expect(messagingSettings.getByRole("button", { name: "허용" })).toHaveCount(2);

  await messagingSettings.getByRole("button", { name: /iMessage/ }).click();
  await page.getByRole("menuitem", { name: "Lead", exact: true }).click();
  await expect(page.getByTestId("messaging-link-code")).toContainText("ABCD-2345");
  await expect(page.getByTestId("messaging-link-code")).toContainText("+15550001111");
  await captureScreenshot(page, testInfo, "messaging-settings-ko");
});

test("Slack setup has one Connect action that opens workspace authorization", async ({
  page,
}, testInfo) => {
  const fixture = (json: unknown) => ({
    contentType: "application/json",
    body: JSON.stringify({ json }),
  });
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill(
      fixture({
        enabled: true,
        providers: ["slack"],
        identities: [],
        openSignup: false,
      }),
    ),
  );
  let personalLinkAvailable = false;
  await page.route("**/rpc/messaging/installations/list", (route) =>
    route.fulfill(fixture({ available: true, installations: [], personalLinkAvailable })),
  );
  await page.route("**/rpc/messaging/channels/list", (route) => route.fulfill(fixture([])));
  await page.route("**/rpc/messaging/connections/list", (route) => route.fulfill(fixture([])));
  await page
    .context()
    .route("**/slack-test-authorize", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Slack authorization</h1>" }),
    );
  let installs = 0;
  let codeRequests = 0;
  await page.route("**/rpc/messaging/installations/start", (route) => {
    installs++;
    return route.fulfill(fixture({ url: new URL("/slack-test-authorize", page.url()).href }));
  });
  await page.route("**/rpc/messaging/link/start", (route) => {
    codeRequests++;
    return route.fulfill(
      fixture({ code: "ABCD-2345", expiresAt: new Date(Date.now() + 600_000).toISOString() }),
    );
  });
  const stamp = Date.now();
  const name = `Slack setup ${stamp}`;
  await signup(page, `slack-setup-${stamp}@rakazo.test`, "password12", name);
  await completeOnboarding(page);
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-messaging").click();
  const settings = page.getByTestId("messaging-settings");
  await expect(settings.getByText("Slack", { exact: true })).toBeVisible();
  const connect = settings.getByRole("button", { name: "Connect Slack", exact: true });
  await expect(connect).toBeEnabled();
  await expect(
    settings.getByRole("button", { name: "Connect a chat app", exact: true }),
  ).toHaveCount(0);
  await expect(settings.getByText("Slack workspace", { exact: true })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Link DMs", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "messaging-connect-slack");
  const popupPromise = page.waitForEvent("popup");
  await connect.click();
  const popup = await popupPromise;
  await expect(popup.getByRole("heading", { name: "Slack authorization" })).toBeVisible();
  expect(installs).toBe(1);
  expect(codeRequests).toBe(0);
  await popup.close();

  // A teammate installed the workspace: personal linking works without installation ownership.
  personalLinkAvailable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(settings.getByRole("button", { name: "Link DMs", exact: true })).toBeEnabled();
  await captureScreenshot(page, testInfo, "messaging-slack-member-link");
  await settings.getByRole("button", { name: "Link DMs", exact: true }).click();
  await expect(settings.getByTestId("messaging-link-code")).toContainText("ABCD-2345");
  expect(installs).toBe(1);
  expect(codeRequests).toBe(1);
});

test("Microsoft Teams links DMs with a code and adds organizations through its own sign-in", async ({
  page,
}, testInfo) => {
  const fixture = (json: unknown) => ({
    contentType: "application/json",
    body: JSON.stringify({ json }),
  });
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill(
      fixture({ enabled: true, providers: ["slack", "teams"], identities: [], openSignup: false }),
    ),
  );
  await page.route("**/rpc/messaging/channels/list", (route) => route.fulfill(fixture([])));
  await page.route("**/rpc/messaging/connections/list", (route) => route.fulfill(fixture([])));
  await page
    .context()
    .route("**/teams-test-authorize", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Organization sign-in</h1>" }),
    );
  const started: unknown[] = [];
  await page.route("**/rpc/messaging/installations/start", (route) => {
    started.push(route.request().postDataJSON()?.json?.provider);
    return route.fulfill(fixture({ url: new URL("/teams-test-authorize", page.url()).href }));
  });
  // The connected organization; it answers as the person's own bot once their bots are listed.
  let organization = { id: "install-teams", botName: "", botId: "" };
  const botMoves: unknown[] = [];
  await page.route("**/rpc/messaging/installations/setBot", (route) => {
    botMoves.push(route.request().postDataJSON()?.json);
    // The organization's rooms start again with the new bot, under a new id.
    organization = { id: "install-teams-2", botId: "bot-lead", botName: "Lead" };
    return route.fulfill(fixture({ ...organization, provider: "teams", workspaceName: "Contoso" }));
  });
  const directMessages: unknown[] = [];
  await page.route("**/rpc/messaging/installations/setDirectMessages", (route) => {
    directMessages.push(route.request().postDataJSON()?.json);
    return route.fulfill(fixture({ ok: true }));
  });
  const stamp = Date.now();
  const name = `Teams setup ${stamp}`;
  await signup(page, `teams-setup-${stamp}@rakazo.test`, "password12", name);
  await completeOnboarding(page);
  // Routed after onboarding, which reads the list too, so the organization can wait for the
  // person's own bot and its menu can offer their other one.
  const ownBot = deferred<{ id: string; name: string }>();
  await page.route("**/rpc/messaging/installations/list", async (route) => {
    const bot = await ownBot.promise;
    if (!organization.botId) organization = { ...organization, botId: bot.id, botName: bot.name };
    await route.fulfill(
      fixture({
        available: true,
        personalLinkAvailable: false,
        providers: [
          { provider: "slack", directMessages: "workspace", personalLinkAvailable: false },
          { provider: "teams", directMessages: "personal", personalLinkAvailable: true },
        ],
        installations: [
          {
            ...organization,
            provider: "teams",
            workspaceName: "Contoso",
            botChangeable: true,
            answersDirectMessages: false,
          },
        ],
      }),
    );
  });
  await page.route("**/rpc/bots/list", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    ownBot.resolve(payload.json[0]);
    payload.json.push(
      { ...payload.json[0], id: "bot-lead", name: "Lead" },
      // A teammate's bot in the same Space, which is not the person's to pick.
      { ...payload.json[0], id: "bot-teammate", name: "Dana's Helper", mine: false },
    );
    await route.fulfill({
      response,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-messaging").click();
  const settings = page.getByTestId("messaging-settings");
  // The connected organization, Teams' own DM link, and adding another, each on its own row.
  const { name: ownBotName } = await ownBot.promise;
  await expect(settings.getByText(`Contoso, ${ownBotName}`)).toBeVisible();
  await expect(settings.getByRole("button", { name: "Link DMs", exact: true })).toBeEnabled();
  await expect(settings.getByRole("button", { name: "Connect Slack", exact: true })).toBeEnabled();
  const addOrganization = settings.getByRole("button", {
    name: "Add Microsoft Teams organization",
    exact: true,
  });
  await expect(addOrganization).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-teams-organization");
  const popupPromise = page.waitForEvent("popup");
  await addOrganization.click();
  const popup = await popupPromise;
  await expect(popup.getByRole("heading", { name: "Organization sign-in" })).toBeVisible();
  expect(started).toEqual(["teams"]);
  await popup.close();

  // The organization's menu moves it to another bot and turns on answering unlinked DMs.
  const options = settings.getByRole("button", { name: "Options for Microsoft Teams" });
  await options.click();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Answer unlinked DMs", exact: true }),
  ).not.toBeChecked();
  await page.getByRole("menuitem", { name: "Change bot", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: "Lead", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Dana's Helper", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "messaging-teams-organization-menu");
  await page.getByRole("menuitem", { name: "Lead", exact: true }).click();
  await expect(settings.getByText("Contoso, Lead")).toBeVisible();
  expect(botMoves).toEqual([{ id: "install-teams", botId: "bot-lead" }]);
  await options.click();
  await page.getByRole("menuitemcheckbox", { name: "Answer unlinked DMs", exact: true }).click();
  await expect.poll(() => directMessages).toEqual([{ id: "install-teams-2", enabled: true }]);
});

test("Discord links DMs with a code and adds servers through its own page", async ({
  page,
}, testInfo) => {
  const fixture = (json: unknown) => ({
    contentType: "application/json",
    body: JSON.stringify({ json }),
  });
  let connected = false;
  // The person's own bot, which the server answers as once it is connected.
  let ownBotId = "";
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill(
      fixture({
        enabled: true,
        providers: ["discord"],
        identities: connected
          ? [
              {
                id: "mi-discord",
                provider: "discord",
                address: "alex",
                botId: ownBotId,
                botName: "Chief",
              },
            ]
          : [],
        openSignup: false,
      }),
    ),
  );
  await page.route("**/rpc/messaging/installations/list", (route) =>
    route.fulfill(
      fixture({
        available: false,
        providers: [
          { provider: "discord", directMessages: "personal", personalLinkAvailable: true },
        ],
        installations: connected
          ? [
              {
                id: "install-discord",
                provider: "discord",
                workspaceName: "Example server",
                botId: ownBotId,
                botName: "Chief",
                botChangeable: true,
              },
            ]
          : [],
      }),
    ),
  );
  await page.route("**/rpc/messaging/channels/list", (route) => route.fulfill(fixture([])));
  await page.route("**/rpc/messaging/connections/list", (route) => route.fulfill(fixture([])));
  await page
    .context()
    .route("**/discord-test-authorize", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Discord authorization</h1>" }),
    );
  const started: unknown[] = [];
  await page.route("**/rpc/messaging/installations/start", (route) => {
    started.push(route.request().postDataJSON()?.json?.provider);
    return route.fulfill(fixture({ url: new URL("/discord-test-authorize", page.url()).href }));
  });
  const stamp = Date.now();
  const name = `Discord setup ${stamp}`;
  await signup(page, `discord-setup-${stamp}@rakazo.test`, "password12", name);
  await completeOnboarding(page);
  // Routed after onboarding, which reads the list too. A second bot gives the server's menu a bot
  // to change to.
  await page.route("**/rpc/bots/list", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    ownBotId = payload.json[0].id;
    payload.json.push({ ...payload.json[0], id: "bot-lead", name: "Lead" });
    await route.fulfill({
      response,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByTestId("settings-nav-messaging").click();
  const settings = page.getByTestId("messaging-settings");
  const addServer = settings.getByRole("button", { name: "Add Discord server", exact: true });
  await expect(settings.getByRole("button", { name: "Link DMs", exact: true })).toBeEnabled();
  await expect(addServer).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-discord");
  const popupPromise = page.waitForEvent("popup");
  await addServer.click();
  const popup = await popupPromise;
  await expect(popup.getByRole("heading", { name: "Discord authorization" })).toBeVisible();
  expect(started).toEqual(["discord"]);
  await popup.close();

  // Back from Discord with a server connected and DMs linked by code.
  await expect.poll(() => ownBotId).not.toBe("");
  connected = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(settings.getByText("Example server, Chief")).toBeVisible();
  await expect(settings.getByText("alex, Chief")).toBeVisible();
  await expect(addServer).toBeVisible();
  await captureScreenshot(page, testInfo, "messaging-discord-server");

  // The holder's menu moves the server to another bot; a Discord DM names no server to answer for.
  await settings.getByRole("button", { name: "Options for Discord" }).first().click();
  await page.getByRole("menuitem", { name: "Change bot", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: "Lead", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Disconnect", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitemcheckbox", { name: "Answer unlinked DMs" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "messaging-discord-server-menu");
});

test("a workspace sign-in the server refuses says why", async ({ page }, testInfo) => {
  const reason = "Only a server admin can connect this organization.";
  await page.route("**/rpc/messaging/installations/complete", (route) =>
    route.fulfill({
      status: 403,
      json: { json: { defined: false, code: "FORBIDDEN", status: 403, message: reason } },
    }),
  );
  const stamp = Date.now();
  await signup(page, `teams-refused-${stamp}@rakazo.test`, "password12", `Refused ${stamp}`);
  await page.goto("/messaging/teams/callback?state=fake-state&code=fake-code");
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await expect(page.getByText("Could not connect", { exact: true })).toBeHidden();
  await captureScreenshot(page, testInfo, "messaging-connection-refused");
});
