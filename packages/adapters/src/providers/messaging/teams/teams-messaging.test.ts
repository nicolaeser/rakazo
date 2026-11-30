import { decodeThreadId, encodeThreadId, TeamsAdapter } from "@chat-adapter/teams";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  ChatSdkMessagingSurface,
  INBOUND_MARKDOWN_MAX_CHARS,
} from "../../../messaging/chat-sdk-surface.js";
import {
  messagingEnvFromProcess,
  messagingPlatformsFromEnv,
} from "../../../messaging/messaging-platforms.js";
import { resolveMessagingThreadId } from "../../../messaging/team-chat/team-chat-messaging.js";

const credentials = {
  teamsAppId: "00000000-0000-4000-8000-000000000001",
  teamsAppPassword: "fake-client-secret",
  teamsAppTenantId: "00000000-0000-4000-8000-000000000002",
};

const SERVICE_URL = "https://smba.trafficmanager.net/teams/";
const BOT = `28:${credentials.teamsAppId}`;
const TENANT = "00000000-0000-4000-8000-0000000000AA";
const CHANNEL = "19:channel-1@thread.tacv2";
const CHAT = "19:chat-1@thread.v2";

const base64url = (value: string) => Buffer.from(value).toString("base64url");
/** A thread id as stored for conversations linked before rooms existed. */
const storedThreadId = (conversationId: string) =>
  `teams:${base64url(conversationId)}:${base64url(SERVICE_URL)}`;

const personal = {
  type: "message",
  id: "1700000000001",
  text: "hello",
  channelId: "msteams",
  serviceUrl: SERVICE_URL,
  from: { id: "29:sender", name: "Test Sender" },
  recipient: { id: BOT, name: "Rakazo" },
  conversation: { id: "a:personal-1", conversationType: "personal", tenantId: TENANT },
  channelData: { tenant: { id: TENANT } },
};

const mention = {
  text: "<at>Rakazo</at> ship it?",
  entities: [{ type: "mention", mentioned: { id: BOT, name: "Rakazo" }, text: "<at>Rakazo</at>" }],
};

const channelPost = {
  ...personal,
  ...mention,
  id: "1700000000100",
  conversation: {
    id: `${CHANNEL};messageid=1700000000100`,
    conversationType: "channel",
    isGroup: true,
  },
  channelData: {
    tenant: { id: TENANT },
    team: { id: "19:team-1@thread.tacv2", name: "Launch" },
    channel: { id: CHANNEL, name: "Releases" },
  },
};

const threadReply = {
  ...channelPost,
  id: "1700000000200",
  text: "sounds good",
  entities: [],
};

const groupChat = {
  ...personal,
  id: "1700000000300",
  conversation: { id: CHAT, conversationType: "groupChat", isGroup: true, name: "Launch crew" },
};

/**
 * Posts each activity to the Teams webhook. Only the SDK's check of Microsoft's signature is
 * replaced, by handing the activity to the adapter's message handling as that check does.
 */
async function receive(
  ...activities: Record<string, unknown>[]
): Promise<MessagingInboundMessage[]> {
  vi.spyOn(TeamsAdapter.prototype, "handleWebhook").mockImplementation(async function (
    this: TeamsAdapter,
    request,
  ) {
    const adapter = this as unknown as {
      handleMessageActivity(context: { activity: unknown }): Promise<void>;
    };
    await adapter.handleMessageActivity({ activity: await request.json() });
    return new Response(null, { status: 200 });
  });
  const surface = new ChatSdkMessagingSurface(messagingPlatformsFromEnv(credentials));
  const events: MessagingInboundMessage[] = [];
  surface.onInbound(async (event) => {
    if (event.type === "message") events.push(event);
  });
  try {
    for (const [index, activity] of activities.entries()) {
      await surface.handleWebhook(
        "teams",
        new Request("https://example.test/api/v1/messaging/webhook/teams", {
          method: "POST",
          body: JSON.stringify(activity),
        }),
      );
      await vi.waitFor(() => expect(events).toHaveLength(index + 1));
    }
    return events;
  } finally {
    await surface.shutdown();
  }
}

describe("Teams messaging", () => {
  it("normalizes credentials and requires the complete configuration for either app type", () => {
    expect(
      messagingEnvFromProcess({
        TEAMS_APP_ID: " app ",
        TEAMS_APP_PASSWORD: " secret ",
        TEAMS_APP_TENANT_ID: " tenant ",
      }),
    ).toMatchObject({ teamsAppId: "app", teamsAppPassword: "secret", teamsAppTenantId: "tenant" });
    for (const key of Object.keys(credentials)) {
      expect(
        messagingPlatformsFromEnv({
          ...credentials,
          teamsAppType: "MultiTenant",
          [key]: undefined,
        }),
      ).toEqual([]);
    }
    expect(messagingPlatformsFromEnv(credentials)[0]).toMatchObject({
      provider: "teams",
      capabilities: {
        direct: true,
        groups: true,
        teamRoomsOnly: true,
        directWorkspaces: true,
        receipt: "typing",
        files: true,
      },
    });
  });

  it.each([
    [undefined, "SingleTenant"],
    ["multitenant", "MultiTenant"],
  ])("mounts app type %s as %s", async (teamsAppType, appType) => {
    const platforms = messagingPlatformsFromEnv({ ...credentials, teamsAppType });
    const surface = new ChatSdkMessagingSurface(platforms);
    try {
      await surface.initialize();
      const adapter = platforms[0]!.adapter as unknown as { config: { appType: string } };
      expect(adapter.config.appType).toBe(appType);
    } finally {
      await surface.shutdown();
    }
  });

  it("refuses to mount an app type it does not know", () => {
    expect(() => messagingPlatformsFromEnv({ ...credentials, teamsAppType: "shared" })).toThrow(
      "TEAMS_APP_TYPE must be SingleTenant or MultiTenant",
    );
  });

  it("rejects unsigned webhook messages without delivering them", async () => {
    const surface = new ChatSdkMessagingSurface(messagingPlatformsFromEnv(credentials));
    const inbound = vi.fn();
    surface.onInbound(inbound);
    try {
      const response = await surface.handleWebhook(
        "teams",
        new Request("https://example.test/api/v1/messaging/webhook/teams", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(personal),
        }),
      );
      expect(response?.status).toBe(401);
      expect(inbound).not.toHaveBeenCalled();
    } finally {
      await surface.shutdown();
    }
  });

  it("delivers a personal message as it did before rooms, naming its organization and no room", async () => {
    expect(await receive(personal)).toStrictEqual([
      {
        type: "message",
        provider: "teams",
        handle: "1700000000001",
        threadId: storedThreadId("a:personal-1"),
        isDirect: true,
        from: "29:sender",
        fromLabel: "Test Sender",
        channelName: null,
        participants: [],
        content: "hello",
        mediaUrl: null,
        workspaceId: TENANT.toLowerCase(),
      },
    ]);
  });

  it("delivers a channel post that mentions the bot as a mention in its own thread", async () => {
    expect(await receive(channelPost)).toStrictEqual([
      {
        type: "message",
        provider: "teams",
        handle: "1700000000100",
        threadId: storedThreadId(`${CHANNEL};messageid=1700000000100`),
        isDirect: false,
        from: "29:sender",
        fromLabel: "Test Sender",
        channelName: "Releases",
        participants: [],
        content: "@Rakazo ship it?",
        mediaUrl: null,
        mentionsBot: true,
        workspaceId: TENANT.toLowerCase(),
        conversationKey: CHANNEL,
        replyThreadId: "1700000000100",
        kind: "mention",
      },
    ]);
  });

  it("delivers a reply that does not mention the bot as ambient, in the post's thread", async () => {
    const [reply] = await receive(threadReply);
    expect(reply).toMatchObject({
      handle: "1700000000200",
      conversationKey: CHANNEL,
      replyThreadId: "1700000000100",
      kind: "ambient",
    });
    expect(reply).not.toHaveProperty("mentionsBot");
  });

  it("delivers a group chat message as a room without reply threads", async () => {
    const [message] = await receive({ ...groupChat, ...mention });
    expect(message).toMatchObject({
      threadId: storedThreadId(CHAT),
      isDirect: false,
      channelName: "Launch crew",
      workspaceId: TENANT.toLowerCase(),
      conversationKey: CHAT,
      replyThreadId: null,
      kind: "mention",
    });
  });

  it("reads the tenant from the conversation when the channel data has none", async () => {
    const { channelData: _, ...activity } = groupChat;
    const conversation = { id: CHAT, conversationType: "groupChat" };
    const [fromConversation, unknown] = await receive(
      { ...activity, conversation: { ...conversation, tenantId: TENANT } },
      { ...activity, id: "1700000000301", conversation },
    );
    expect(fromConversation?.workspaceId).toBe(TENANT.toLowerCase());
    expect(unknown).not.toHaveProperty("workspaceId");
  });

  it("marks a message from another bot's account", async () => {
    const [message] = await receive({
      ...groupChat,
      from: { id: "28:00000000-0000-4000-8000-000000000009", name: "Deploy Bot", role: "bot" },
    });
    expect(message?.senderIsBot).toBe(true);
  });

  it("writes a mention as a name in text too long to parse", async () => {
    const [message] = await receive({
      ...channelPost,
      text: `<at>Rakazo</at> ${"word ".repeat(INBOUND_MARKDOWN_MAX_CHARS / 5)}`,
    });
    expect(message?.content.startsWith("@Rakazo word")).toBe(true);
    expect(message?.kind).toBe("mention");
  });

  it.each([
    ["a personal chat", personal],
    ["a channel", channelPost],
  ])("offers an inline picture and a shared file from %s for download", async (_name, activity) => {
    const [message] = await receive({
      ...activity,
      attachments: [
        { contentType: "text/html", content: "<p>hello</p>" },
        { contentType: "image/png", contentUrl: `${SERVICE_URL}v3/attachments/1/views/original` },
        {
          contentType: "application/vnd.microsoft.teams.file.download.info",
          contentUrl: "https://contoso.sharepoint.example/report.pdf",
          name: "report.pdf",
          content: {
            downloadUrl: "https://contoso.sharepoint.example/download?tempauth=fake",
            fileType: "pdf",
          },
        },
      ],
    });
    expect(message?.attachments).toEqual([
      { name: "image", mimeType: "image/png", fetch: expect.any(Function) },
      { name: "report.pdf", mimeType: "application/pdf", fetch: expect.any(Function) },
    ]);
  });
});

describe("Teams thread ids", () => {
  it("keeps the stored format of a personal chat's thread id", () => {
    const id = encodeThreadId({
      conversationId: "a:personal-1",
      serviceUrl: SERVICE_URL,
      conversationType: "personal",
    });
    expect(id).toBe(storedThreadId("a:personal-1"));
  });

  it.each([
    ["a channel", CHANNEL],
    // An older channel id the adapter cannot tell from a chat, so it writes the type out.
    ["a channel whose id names no type", "19:channel-2@thread.skype"],
  ])("addresses a reply thread in %s with the adapter's own id for it", (_name, channel) => {
    const [platform] = messagingPlatformsFromEnv(credentials);
    const surface = new ChatSdkMessagingSurface([platform!]);
    const thread = (root: string) =>
      encodeThreadId({
        conversationId: `${channel};messageid=${root}`,
        serviceUrl: SERVICE_URL,
        conversationType: "channel",
      });

    const resolved = resolveMessagingThreadId(thread("111"), "222", surface.platforms());

    expect(resolved).toBe(thread("222"));
    expect(decodeThreadId(resolved).serviceUrl).toBe(SERVICE_URL);
  });

  it("keeps a group chat's thread id, which has no reply threads", () => {
    const [platform] = messagingPlatformsFromEnv(credentials);
    const chat = encodeThreadId({
      conversationId: CHAT,
      serviceUrl: SERVICE_URL,
      conversationType: "groupChat",
    });
    expect(resolveMessagingThreadId(chat, "222", [platform!])).toBe(chat);
  });
});
