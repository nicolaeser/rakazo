import { describe, expect, it } from "vitest";
import {
  availableChatApps,
  connectableChatApps,
  isAvailableChatApp,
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
    expect(apps.installProviders).toEqual(["slack"]);
    expect(apps.linkProviders).toEqual(["telegram"]);
    expect(apps.otherIdentities).toEqual([{ provider: "signal" }]);
  });

  it("lists an app whose direct messages are personal with its workspaces and with the linked apps", () => {
    const apps = messagingChatApps({
      providers: ["slack", "teams"],
      connectable: [slack, teams],
      installations: [{ provider: "teams" }],
      identities: [{ provider: "teams" }],
    });
    expect(apps.installable).toEqual(["slack", "teams"]);
    expect(apps.installProviders).toEqual(["slack", "teams"]);
    expect(apps.linkProviders).toEqual(["teams"]);
    expect(apps.otherIdentities).toEqual([]);
  });

  it("keeps accounts on apps no longer offered", () => {
    const apps = messagingChatApps({
      providers: ["telegram"],
      connectable: [],
      installations: [],
      identities: [{ provider: "slack" }],
    });
    expect(apps).toMatchObject({ installProviders: [], linkProviders: ["telegram"] });
    expect(apps.otherIdentities).toEqual([{ provider: "slack" }]);
  });
});

it("offers each chat app a routine can start from, or the first unavailable when there is none", () => {
  expect(routineMessageApps(["telegram", "teams", "slack"])).toEqual([
    { provider: "slack", available: true },
    { provider: "teams", available: true },
  ]);
  expect(routineMessageApps(["teams"])).toEqual([{ provider: "teams", available: true }]);
  expect(routineMessageApps(["telegram"])).toEqual([{ provider: "slack", available: false }]);
});
