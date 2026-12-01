import { describe, expect, it } from "vitest";
import {
  availableChatApps,
  canChangeWorkspaceBot,
  connectableChatApps,
  isAvailableChatApp,
  messagingBotChoices,
  messagingChatApps,
  messagingConnectOptions,
  messagingProviderLabel,
  messagingProviderName,
  messagingProviderNamed,
  routineMessageApps,
} from "./messaging-providers.js";

describe("messaging provider labels", () => {
  it("names known providers and falls back to the raw id", () => {
    expect(messagingProviderName("sendblue")).toBe("iMessage");
    expect(messagingProviderName("telegram")).toBe("Telegram");
    expect(messagingProviderName("photon")).toBe("iMessage (Photon)");
    expect(messagingProviderName("teams")).toBe("Microsoft Teams");
    expect(messagingProviderName("signal")).toBe("signal");
  });

  it("finds a provider a user names by its id or its name", () => {
    expect(messagingProviderNamed("Slack", ["telegram", "slack"])).toBe("slack");
    expect(messagingProviderNamed("imessage", ["sendblue"])).toBe("sendblue");
    expect(messagingProviderNamed("slack", ["telegram"])).toBeNull();
    expect(messagingProviderNamed(" ", ["slack"])).toBeNull();
  });

  it("names extra Telegram bots after their configured name", () => {
    expect(messagingProviderName("telegram-work")).toBe("Telegram (work)");
    expect(messagingProviderLabel("telegram-work")).toBe("Telegram (work)");
  });

  it("names extra Photon projects after their configured name", () => {
    expect(messagingProviderName("photon-pm")).toBe("iMessage (pm)");
    expect(messagingProviderLabel("photon-pm")).toBe("iMessage (pm)");
  });

  it("narrows iMessage to its transport", () => {
    expect(messagingProviderLabel("sendblue", "SMS")).toBe("SMS");
    expect(messagingProviderLabel("sendblue", "fax")).toBe("iMessage");
  });
});

const slack = { provider: "slack", directMessages: "workspace" } as const;
const teams = { provider: "teams", directMessages: "personal" } as const;

it("offers a workspace connection once, including before a workspace is connected", () => {
  expect(messagingConnectOptions(["slack", "telegram", "slack"], [slack])).toEqual([
    { provider: "slack", method: "install" },
    { provider: "telegram", method: "link" },
  ]);
  expect(messagingConnectOptions([], [slack])).toEqual([{ provider: "slack", method: "install" }]);
  expect(messagingConnectOptions(["slack"], [])).toEqual([{ provider: "slack", method: "link" }]);
});

it("offers an app whose direct messages are personal both ways", () => {
  expect(messagingConnectOptions(["teams", "telegram"], [teams])).toEqual([
    { provider: "teams", method: "link" },
    { provider: "teams", method: "install" },
    { provider: "telegram", method: "link" },
  ]);
  expect(availableChatApps(["teams", "telegram"], [slack, teams])).toEqual([
    "teams",
    "telegram",
    "slack",
  ]);
});

it("reads the apps that connect workspaces from a status, and one app from an older server's", () => {
  const providers = [
    { ...slack, personalLinkAvailable: false },
    { ...teams, personalLinkAvailable: true },
  ];
  // The legacy fields are ignored once the server lists its apps, even when it lists none.
  expect(connectableChatApps({ available: true, providers })).toEqual(providers);
  expect(connectableChatApps({ available: true, providers: [] })).toEqual([]);
  expect(connectableChatApps({ available: true, personalLinkAvailable: true })).toEqual([
    { ...slack, personalLinkAvailable: true },
  ]);
  expect(connectableChatApps({ available: false })).toEqual([]);
});

it("recognizes a catalog app that is also a chat app people can connect here", () => {
  const chatApps = availableChatApps(["telegram"], [slack]);
  expect(chatApps).toEqual(["telegram", "slack"]);
  expect(isAvailableChatApp({ name: "Slack", slug: "SLACK" }, chatApps)).toBe(true);
  expect(isAvailableChatApp({ name: "Telegram Bot", slug: "telegram" }, chatApps)).toBe(true);
  expect(isAvailableChatApp({ name: "Notion", slug: "notion" }, chatApps)).toBe(false);
  expect(isAvailableChatApp({ name: "Slack", slug: "slack" }, [])).toBe(false);
  expect(isAvailableChatApp({ name: "Telegram", slug: "tg" }, ["telegram-work"])).toBe(true);
});

describe("messaging chat apps", () => {
  it("lists an app with saved workspaces once, beside them, even when it also links with a code", () => {
    const apps = messagingChatApps({
      providers: ["slack", "telegram"],
      connectable: [],
      installations: [{ provider: "slack" }],
      identities: [{ provider: "telegram" }, { provider: "slack" }, { provider: "signal" }],
    });
    expect(apps.workspaceApps).toEqual([
      { provider: "slack", personalLink: false, connect: null, memberLink: false },
    ]);
    expect(apps.linkProviders).toEqual(["telegram"]);
    expect(apps.otherIdentities).toEqual([{ provider: "signal" }]);
  });

  it("connects a workspace from the app's own row until one is saved", () => {
    const apps = (installations: { provider: string }[]) =>
      messagingChatApps({
        providers: ["slack"],
        connectable: [slack],
        installations,
        identities: [],
      }).workspaceApps[0]?.connect;
    expect(apps([])).toBe("row");
    expect(apps([{ provider: "slack" }])).toBe("add");
  });

  it("lists an app whose direct messages are personal with its code link, and adds workspaces after it", () => {
    const apps = messagingChatApps({
      providers: ["teams", "telegram"],
      connectable: [teams],
      installations: [],
      identities: [{ provider: "teams" }],
    });
    expect(apps.workspaceApps).toEqual([
      { provider: "teams", personalLink: true, connect: "add", memberLink: false },
    ]);
    expect(apps.linkProviders).toEqual(["telegram"]);
    expect(apps.otherIdentities).toEqual([]);
  });

  it("offers a teammate's workspace link only where direct messages arrive through one", () => {
    const apps = messagingChatApps({
      providers: ["slack", "teams"],
      connectable: [
        { ...slack, personalLinkAvailable: true },
        { ...teams, personalLinkAvailable: true },
      ],
      installations: [],
      identities: [],
    });
    expect(apps.workspaceApps.map(({ provider, memberLink }) => [provider, memberLink])).toEqual([
      ["slack", true],
      ["teams", false],
    ]);
  });

  it("offers no connection to a person who may not connect, and keeps what they can still do", () => {
    const apps = (installations: { provider: string }[]) =>
      messagingChatApps({
        providers: ["slack", "teams"],
        connectable: [
          { ...slack, personalLinkAvailable: true, canConnect: false },
          { ...teams, personalLinkAvailable: true, canConnect: false },
        ],
        installations,
        identities: [],
      });
    // Teams' code link stays, as on a deployment where organizations cannot connect.
    expect(apps([])).toMatchObject({
      workspaceApps: [{ provider: "slack", connect: null, memberLink: true }],
      linkProviders: ["teams"],
    });
    expect(apps([{ provider: "teams" }]).workspaceApps).toEqual([
      { provider: "slack", personalLink: false, connect: null, memberLink: true },
      { provider: "teams", personalLink: true, connect: null, memberLink: false },
    ]);
  });

  it("keeps accounts on apps no longer offered", () => {
    const apps = messagingChatApps({
      providers: ["telegram"],
      connectable: [],
      installations: [],
      identities: [{ provider: "slack" }],
    });
    expect(apps).toMatchObject({ workspaceApps: [], linkProviders: ["telegram"] });
    expect(apps.otherIdentities).toEqual([{ provider: "slack" }]);
  });
});

it("changes a connection's bot only where it can move and answers as one of the open Space's", () => {
  const bots = [{ id: "bot-1" }, { id: "bot-2" }];
  expect(canChangeWorkspaceBot({ botId: "bot-1", botChangeable: true }, bots)).toBe(true);
  expect(canChangeWorkspaceBot({ botId: "bot-1" }, bots)).toBe(false);
  expect(canChangeWorkspaceBot({ botId: "bot-1", botChangeable: true }, [bots[0]!])).toBe(false);
  // Its bot lives in another Space: these bots are not its choices.
  expect(canChangeWorkspaceBot({ botId: "bot-9", botChangeable: true }, bots)).toBe(false);
  // A teammate's bot is no other bot to move it to.
  expect(
    canChangeWorkspaceBot({ botId: "bot-1", botChangeable: true }, [
      { id: "bot-1", mine: true },
      { id: "bot-2", mine: false },
    ]),
  ).toBe(false);
});

it("offers only a person's own bots, or every bot where the server does not say whose", () => {
  expect(
    messagingBotChoices([
      { id: "bot-1", mine: true },
      { id: "bot-2", mine: false },
      { id: "bot-3" },
    ]).map(({ id }) => id),
  ).toEqual(["bot-1", "bot-3"]);
});

it("offers each chat app a routine can start from, or the first unavailable when there is none", () => {
  expect(routineMessageApps(["telegram", "teams", "slack"])).toEqual([
    { provider: "slack", available: true },
    { provider: "teams", available: true },
  ]);
  expect(routineMessageApps(["teams"])).toEqual([{ provider: "teams", available: true }]);
  expect(routineMessageApps(["telegram"])).toEqual([{ provider: "slack", available: false }]);
});
