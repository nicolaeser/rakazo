import type { TeamsAdapter, TeamsFormatConverter } from "@chat-adapter/teams";
import type {
  MessagingInboundMessage,
  MessagingOutbound,
  MessagingOutboundAttachment,
} from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Adapter } from "chat";
import { parseMarkdown, text, walkAst } from "chat";
import { imageHeaderDimensions } from "../../../media/image-dimensions.js";
import {
  boundInboundMarkdown,
  INBOUND_MARKDOWN_MAX_CHARS,
} from "../../../messaging/chat-sdk-surface.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import { teamsReplyThread, teamsThread } from "./teams-thread-id.js";

/**
 * One bot registration serves every conversation. A personal chat is linked to one person's bot,
 * or answered by the bot their organization connected; a channel or group chat is a team room of
 * the organization it belongs to.
 */
export const teamsMessaging = defineMessagingPlatform({
  env: {
    teamsAppId: { name: "TEAMS_APP_ID", required: true },
    teamsAppPassword: { name: "TEAMS_APP_PASSWORD", required: true },
    teamsAppTenantId: { name: "TEAMS_APP_TENANT_ID", required: true },
    /** `MultiTenant` when the registration serves other organizations; single-tenant otherwise. */
    teamsAppType: { name: "TEAMS_APP_TYPE" },
    /** `true` once the registration's sign-in redirect is set up, so organizations can connect. */
    teamsWorkspaceInstall: { name: "TEAMS_WORKSPACE_INSTALL" },
  },
  mount(env) {
    const config = {
      appId: env.teamsAppId,
      appPassword: env.teamsAppPassword,
      appTenantId: env.teamsAppTenantId,
      appType: teamsAppType(env.teamsAppType),
    };
    return {
      provider: "teams",
      outbound: teamsOutbound,
      capabilities: {
        direct: true,
        groups: true,
        teamRoomsOnly: true,
        directWorkspaces: true,
        receipt: "typing",
        files: true,
      },
      adapter: lazyChatAdapter("teams", async () => {
        const { createTeamsAdapter } = await import("@chat-adapter/teams");
        const adapter = createTeamsAdapter(config);
        boundInboundMarkdown(adapter);
        keepMentionsReadable(adapter);
        renderReplies(adapter);
        readConnectorAnswers(adapter);
        skipChannelTyping(adapter);
        return adapter;
      }),
      replyThread: teamsReplyThread,
      // As room messages carry it: a multi-tenant registration receives other organizations' too.
      homeWorkspaceId: env.teamsAppTenantId.toLowerCase(),
      enrichTeamRoom: enrichTeamsRoom,
      channelName: teamsRoomName,
      acceptsAttachment: teamsShowsInline,
      isPermanentSendError: (error) => asRecord(error)?.originalError instanceof TeamsRefusal,
    };
  },
});

/** Unset keeps the single-tenant registration. Any other value must name a type, or startup fails. */
function teamsAppType(setting: string | undefined): "SingleTenant" | "MultiTenant" {
  const value = setting?.toLowerCase();
  if (!value || value === "singletenant") return "SingleTenant";
  if (value === "multitenant") return "MultiTenant";
  throw new Error("TEAMS_APP_TYPE must be SingleTenant or MultiTenant");
}

/**
 * Teams counts a message as UTF-16 with its markup. Its documentation gives about 100 KB and asks
 * for 80 KB at most; it gave 28 KB before, the bound kept here. The adapter writes a part out
 * again, and that grows without a fixed ratio (see `teamsText`), so a part is split as it was
 * written, to 12 KB, and measured again as it is posted.
 */
const TEAMS_TEXT_LIMIT = 6_000;
const TEAMS_POSTED_LIMIT = 14_000;

/** Teams shows a bot's picture inline up to 1 MB and 1024 pixels a side. */
const TEAMS_IMAGE_MAX_BYTES = 1_000_000;
const TEAMS_IMAGE_MAX_SIDE = 1024;

/** The adapter's renderer loads with its SDK, so a part is split by the text it is written as. */
const teamsOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) => splitMarkdown(body, { limit: TEAMS_TEXT_LIMIT, sent: (markdown) => [markdown] }),
  attachmentLimitBytes: TEAMS_IMAGE_MAX_BYTES,
};

/**
 * A still PNG or JPEG within the size Teams shows. Teams may accept a larger picture without
 * showing it, and takes a document only through an upload the adapter does not do, so neither is
 * sent. A GIF is left out as well: nothing here reads its size.
 */
function teamsShowsInline({ data, mimeType }: MessagingOutboundAttachment): boolean {
  if (mimeType !== "image/png" && mimeType !== "image/jpeg") return false;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const [width, height, frames] = imageHeaderDimensions(bytes.toString("base64"), mimeType) ?? [];
  return (
    width !== undefined &&
    height !== undefined &&
    width <= TEAMS_IMAGE_MAX_SIDE &&
    height <= TEAMS_IMAGE_MAX_SIDE &&
    frames === 1
  );
}

/**
 * Text past the shared Markdown bound takes the SDK's own plain-text fallback, which still writes
 * a mention as `@name`. The shared bound would keep the `<at>` tags.
 */
function keepMentionsReadable(adapter: TeamsAdapter): void {
  const { formatConverter } = adapter as unknown as {
    formatConverter: { maxIncomingParseLength: number };
  };
  formatConverter.maxIncomingParseLength = INBOUND_MARKDOWN_MAX_CHARS;
}

/** Posts a reply as `teamsText` writes it, in place of the adapter's own rendering of it. */
function renderReplies(adapter: TeamsAdapter): void {
  const postMessage = adapter.postMessage.bind(adapter);
  const { formatConverter } = adapter as unknown as { formatConverter: TeamsFormatConverter };
  Object.assign(adapter, {
    postMessage: async (threadId, message) => {
      if (typeof message !== "object" || !("markdown" in message))
        return postMessage(threadId, message);
      const { markdown, ...rest } = message;
      return postMessage(threadId, { ...rest, raw: teamsText(formatConverter, markdown) });
    },
  } satisfies Pick<Adapter, "postMessage">);
}

/**
 * A reply as the adapter renders it, but for what it gets wrong. It writes a Markdown image out as
 * nothing, so one goes as a link to its address. Markdown nested too deep overflows it. And its
 * rendering can be many times the reply's length: it writes a bare address out as a link twice
 * over, pads every table cell, and indents each line of a nested list item by its depth. A reply it
 * cannot render, or renders past what Teams takes, goes out as the text it was written as.
 */
function teamsText(converter: TeamsFormatConverter, markdown: string): string {
  let reason = "rendering its Markdown failed";
  try {
    const rendered = converter.fromAst(
      walkAst(parseMarkdown(markdown), (node) =>
        node.type === "image"
          ? { type: "link", url: node.url, children: [text(node.alt || node.url)] }
          : node,
      ),
    );
    if (rendered.length <= TEAMS_POSTED_LIMIT) return rendered;
    reason = "its rendering is larger than Teams accepts";
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  getLogger().warn(`sending a Teams reply as literal text: ${reason}`);
  return markdown;
}

/** Connector answers Microsoft documents as final: retrying sends the same request again. */
const REFUSED_STATUSES = new Set([400, 403, 404, 413]);

/** The connector will not take this message: the bot was removed or blocked, or the thread is gone. */
class TeamsRefusal extends Error {
  override readonly name = "TeamsRefusal";
}

type SendTo = (target: unknown, activity: unknown) => Promise<unknown>;

/**
 * The SDK turns a failed connector call into its own error and drops the answer. This reads the
 * answer first, so a refusal reaches `isPermanentSendError` as the SDK error's original, and a
 * throttled call keeps the wait it was told, where the SDK looks for it.
 */
function readConnectorAnswers(adapter: TeamsAdapter): void {
  const { app } = adapter as unknown as { app: { sendTo: SendTo } };
  const sendTo = app.sendTo.bind(app);
  app.sendTo = (target, activity) =>
    sendTo(target, activity).catch((error: unknown) => {
      throw connectorFailure(error);
    });
}

function connectorFailure(error: unknown): unknown {
  const response = asRecord(asRecord(error)?.response);
  if (typeof response?.status !== "number") return error;
  // No error code in the message: the SDK reads "permission" in one as a denial of its own.
  if (REFUSED_STATUSES.has(response.status))
    return new TeamsRefusal(`Teams refused the message (${response.status})`, { cause: error });
  const waitMs = parseRetryAfter(stringField(asRecord(response.headers) ?? {}, "retry-after"));
  return waitMs === undefined
    ? error
    : Object.assign(error as object, { retryAfter: waitMs / 1000 });
}

/** A channel shows no typing indicator, so none is sent there. */
function skipChannelTyping(adapter: TeamsAdapter): void {
  const startTyping = adapter.startTyping.bind(adapter);
  Object.assign(adapter, {
    startTyping: async (threadId, status) => {
      if (!teamsThread(threadId).isChannel) await startTyping(threadId, status);
    },
  } satisfies Pick<Adapter, "startTyping">);
}

function field(record: unknown, key: string): Record<string, unknown> {
  return asRecord(asRecord(record)?.[key]) ?? {};
}

/** The channel's name, else its team's, else the chat's, when the activity carries one. */
function teamsRoomName(raw: unknown): string | null {
  const channelData = field(raw, "channelData");
  return (
    stringField(field(channelData, "channel"), "name") ??
    stringField(field(channelData, "team"), "name") ??
    stringField(field(raw, "conversation"), "name") ??
    null
  );
}

/**
 * Fields the Chat SDK message does not carry. A personal chat is not a room: it gets the
 * organization its person wrote from and nothing else, so its thread and sender stay as linked.
 */
function enrichTeamsRoom(
  raw: unknown,
  base: MessagingInboundMessage,
): Partial<MessagingInboundMessage> {
  const tenantId =
    stringField(field(field(raw, "channelData"), "tenant"), "id") ??
    stringField(field(raw, "conversation"), "tenantId");
  const workspace = tenantId ? { workspaceId: tenantId.toLowerCase() } : {};
  if (base.isDirect) return workspace;
  const { roomId, rootMessageId } = teamsThread(base.threadId);
  const senderIsBot =
    stringField(field(raw, "from"), "role")?.toLowerCase() === "bot" || base.from.startsWith("28:");
  return {
    ...workspace,
    conversationKey: roomId,
    replyThreadId: rootMessageId,
    kind: base.mentionsBot ? "mention" : "ambient",
    ...(senderIsBot ? { senderIsBot: true } : {}),
  };
}
