import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type {
  DiscordAdapter,
  DiscordAdapterConfig,
  DiscordFormatConverter,
} from "@chat-adapter/discord";
import type { MessagingInboundMessage, MessagingOutbound } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import type { Adapter, Content } from "chat";
import { text, toPlainText, walkAst } from "chat";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import { boundInboundMarkdown } from "../../../messaging/chat-sdk-surface.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import { quietChatLogger } from "../../../messaging/quiet-chat-logger.js";
import type { DiscordRequest } from "./discord-api.js";
import { DISCORD_API_URL, DiscordApiError, discordApi } from "./discord-api.js";
import type { DiscordListenerTiming } from "./discord-gateway.js";
import { discordListener, discordListenerNotes, displayName } from "./discord-gateway.js";
import type { OpenDiscordGateway } from "./discord-gateway-socket.js";
import { discordGatewaySocket } from "./discord-gateway-socket.js";
import { discordReplyThread, discordThread } from "./discord-thread-id.js";
import { warnUnlessCodeGrantRequired } from "./discord-workspace-authorizer.js";

/**
 * One bot serves every conversation. A direct message is linked to one person's bot; a server
 * channel is a team room of the server it is in, once someone connects that server.
 */
export const discordMessaging = defineMessagingPlatform({
  env: {
    discordBotToken: { name: "DISCORD_BOT_TOKEN", required: true },
    discordApplicationId: { name: "DISCORD_APPLICATION_ID", required: true },
    /** Set once the application's redirect is registered, so people can connect their servers. */
    discordClientSecret: { name: "DISCORD_CLIENT_SECRET" },
  },
  mount: (env) =>
    mountDiscord({
      botToken: env.discordBotToken,
      applicationId: env.discordApplicationId,
      serverConnections: Boolean(env.discordClientSecret),
    }),
});

export interface DiscordBot {
  botToken: string;
  applicationId: string;
  /** People connect their servers to it here. */
  serverConnections?: boolean;
}

/**
 * The mount for one bot. For tests, `fetcher` replaces only the calls to Discord's API, and
 * `receiving.open` only the socket its events arrive over.
 */
export function mountDiscord(
  bot: DiscordBot,
  fetcher?: typeof fetch,
  receiving: { open?: OpenDiscordGateway; timing?: Partial<DiscordListenerTiming> } = {},
): MessagingPlatform {
  const request = discordApi(bot.botToken, fetcher);
  const adapter = lazyChatAdapter("discord", async () => {
    const { createDiscordAdapter } = await import("@chat-adapter/discord");
    const loaded = createDiscordAdapter(discordAdapterConfig(bot));
    boundInboundMarkdown(loaded);
    sendThroughApi(loaded, request, typingOnce());
    renderReplies(loaded);
    receiveFromListener(loaded);
    return loaded;
  });
  return {
    provider: "discord",
    outbound: discordOutbound,
    capabilities: {
      direct: true,
      groups: true,
      teamRoomsOnly: true,
      receipt: "typing",
      files: true,
    },
    adapter,
    listen: discordListener({
      applicationId: bot.applicationId,
      request,
      open: receiving.open ?? discordGatewaySocket(bot.botToken, request),
      ...(bot.serverConnections ? { onceOpen: () => warnUnlessCodeGrantRequired(request) } : {}),
      ...(receiving.timing ? { timing: receiving.timing } : {}),
    }),
    replyThread: discordReplyThread,
    enrichTeamRoom: enrichDiscordRoom,
    channelName: (raw) => discordListenerNotes(raw)?.roomName ?? null,
    postOnce: (threadId, message, idempotencyKey) =>
      sendOnce.run(nonce(idempotencyKey), () => adapter.postMessage(threadId, message)),
    isPermanentSendError: (error) =>
      error instanceof DiscordApiError && error.code !== undefined && REFUSED_CODES.has(error.code),
  };
}

/**
 * Every setting the SDK would otherwise take from the process environment is given here, so a
 * stray `DISCORD_*` variable changes nothing.
 */
export function discordAdapterConfig({
  botToken,
  applicationId,
}: DiscordBot): DiscordAdapterConfig {
  return {
    botToken,
    applicationId,
    apiUrl: DISCORD_API_URL,
    mentionRoleIds: [],
    respondToChannelIds: [],
    // The SDK refuses to start without a way to check requests to its HTTP interactions endpoint.
    // Nothing is received there (see `receiveFromListener`), so the check it gets passes no request.
    webhookVerifier: () => false,
    // It logs the start of every message at info.
    logger: quietChatLogger("discord"),
  };
}

/**
 * Discord takes 2,000 characters in a message, and the adapter cuts a longer one short. It writes
 * a part out again, which can grow (see `discordText`), so a part is split as it was written, with
 * room to grow, and measured again as it is posted.
 */
const DISCORD_WRITTEN_LIMIT = 1_800;
const DISCORD_POSTED_LIMIT = 2_000;

/** The size Discord takes for one file from any account, on a server of any boost level. */
const DISCORD_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 30_000;

/**
 * The adapter's renderer loads with its SDK, so a part is split by the text it is written as.
 * Discord shows an uploaded picture inline by itself, so a file of any kind goes as an upload.
 */
const discordOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) =>
    splitMarkdown(body, { limit: DISCORD_WRITTEN_LIMIT, sent: (markdown) => [markdown] }),
  attachmentLimitBytes: DISCORD_UPLOAD_MAX_BYTES,
};

/**
 * Discord's answers that sending the same message again cannot change: the channel, server or
 * person is gone, the bot may not see or write there, the person takes no direct messages from
 * it, or the message itself is refused.
 */
const REFUSED_CODES = new Set([
  10003, // Unknown channel
  10004, // Unknown guild
  10013, // Unknown user
  40005, // Request entity too large
  50001, // Missing access
  50006, // Cannot send an empty message
  50007, // Cannot send messages to this user
  50008, // Cannot send messages in a non-text channel
  50013, // You lack permissions to perform that action
  50033, // Invalid recipient(s)
  50035, // Invalid form body
  50278, // Cannot send messages to this user due to having no mutual guilds
  160005, // Thread is locked
  200000, // Message was blocked by automatic moderation
  240000, // Message blocked by harmful links filter
]);

type FileUpload = { data: Buffer | Blob | ArrayBuffer; filename: string; mimeType?: string };

const MESSAGES_PATH = /^\/channels\/\d+\/messages$/;
const TYPING_PATH = /^\/channels\/\d+\/typing$/;

/** Discord shows a typing indicator for ten seconds, or until the bot posts. */
const TYPING_SHOWN_MS = 8_000;
/** Channels remembered at once as showing it. Past it, the longest shown is forgotten first. */
const MAX_TYPING_CHANNELS = 10_000;

/**
 * Whether to ask Discord to show typing at `path` now: not while that channel still shows it. One
 * token serves every server, so a burst of mentions in a channel would otherwise each be a request
 * against the bot's limits, which Discord enforces for every server at once.
 */
function typingOnce(): (path: string) => boolean {
  const shownUntil = new Map<string, number>();
  return (path) => {
    const now = Date.now();
    for (const [shown, until] of shownUntil) {
      if (until > now) break;
      shownUntil.delete(shown);
    }
    if (shownUntil.has(path)) return false;
    shownUntil.set(path, now + TYPING_SHOWN_MS);
    if (shownUntil.size > MAX_TYPING_CHANNELS) shownUntil.delete(shownUntil.keys().next().value!);
    return true;
  };
}

/** The key of the send in progress, for the one message it posts. */
const sendOnce = new AsyncLocalStorage<string>();

/** Discord takes a key of up to 25 characters. */
function nonce(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey).digest("base64url").slice(0, 25);
}

/**
 * A message as it is posted. Only people can be mentioned: a reply never notifies a role or
 * everyone in a server, whatever its text says. A send with a key is posted once: Discord answers
 * a repeat within a few minutes with the message it already has.
 */
function outgoing(payload: unknown): unknown {
  const key = sendOnce.getStore();
  return {
    ...(payload as object),
    allowed_mentions: { parse: ["users"] },
    ...(key ? { nonce: key, enforce_nonce: true } : {}),
  };
}

/**
 * Makes the adapter's calls to Discord through `request` in place of its own, which have no time
 * limit, drop the wait a rate limit asks for, and upload a file without reading why one failed.
 * An error is then a `DiscordApiError`, not the adapter's own, which nothing mounted here reads.
 */
function sendThroughApi(
  adapter: DiscordAdapter,
  request: DiscordRequest,
  showTyping: (path: string) => boolean,
): void {
  Object.assign(adapter, {
    discordFetch: async (path: string, method: string, body?: unknown) => {
      if (method === "POST" && TYPING_PATH.test(path) && !showTyping(path))
        return new Response(null, { status: 204 });
      return request(path, {
        method,
        body: method === "POST" && MESSAGES_PATH.test(path) ? outgoing(body) : body,
      });
    },
    postMessageWithFiles: async (
      channelId: string,
      threadId: string,
      payload: unknown,
      files: FileUpload[],
    ) => {
      const form = new FormData();
      form.append("payload_json", JSON.stringify(outgoing(payload)));
      for (const [index, file] of files.entries()) {
        const blob = new Blob([file.data as BlobPart], {
          type: file.mimeType || "application/octet-stream",
        });
        form.append(`files[${index}]`, blob, file.filename);
      }
      const response = await request(`/channels/${channelId}/messages`, {
        method: "POST",
        body: form,
        timeoutMs: UPLOAD_TIMEOUT_MS,
      });
      const raw = (await response.json()) as { id: string };
      return { id: raw.id, threadId, raw };
    },
  });
}

/**
 * Posts a reply as `discordText` writes it, and renders what the adapter's renderer gets wrong
 * in a form Discord shows.
 */
function renderReplies(adapter: DiscordAdapter): void {
  const { formatConverter } = adapter as unknown as { formatConverter: DiscordFormatConverter };
  const fromAst = formatConverter.fromAst.bind(formatConverter);
  formatConverter.fromAst = (ast) => fromAst(walkAst(ast, shownByDiscord));
  const renderPostable = formatConverter.renderPostable.bind(formatConverter);
  formatConverter.renderPostable = (message) =>
    typeof message === "object" && "markdown" in message
      ? discordText(message.markdown, () => renderPostable(message))
      : renderPostable(message);
}

/**
 * The adapter writes an image out as nothing, so one goes as a link to its address. It drops a
 * heading's marks, which Discord shows three levels of. And it writes an email address out as a
 * link to itself, which Discord shows as its markup.
 */
function shownByDiscord(node: Content): Content {
  if (node.type === "image")
    return { type: "link", url: node.url, children: [text(node.alt || node.url)] };
  if (node.type === "heading")
    return {
      type: "paragraph",
      children: [text(`${"#".repeat(Math.min(node.depth, 3))} `), ...node.children],
    };
  if (node.type === "link" && node.url.startsWith("mailto:")) {
    const label = toPlainText({
      type: "root",
      children: [{ type: "paragraph", children: [node] }],
    });
    if (node.url === `mailto:${label}`) return text(label);
  }
  return node;
}

/**
 * A reply as the adapter renders it. Its rendering can be longer than the reply: it pads every
 * table cell to its column, writes `@name` as a mention and a bare `www.` address as a link, and
 * indents nested list items. Markdown nested too deep overflows it. A reply it cannot render, or
 * renders past what Discord takes, goes out as the text it was written as, which Discord reads as
 * Markdown too.
 */
function discordText(markdown: string, render: () => string): string {
  let reason = "rendering its Markdown failed";
  try {
    const rendered = render();
    if (rendered.length <= DISCORD_POSTED_LIMIT) return rendered;
    reason = "its rendering is longer than Discord accepts";
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  getLogger().warn(`sending a Discord reply as literal text: ${reason}`);
  return markdown;
}

interface ForwardedEvents {
  handleForwardedGatewayEvent(
    event: { type: string; timestamp: number; data: unknown },
    options?: unknown,
  ): Promise<Response>;
}

/**
 * Messages arrive over the socket the listener holds, and the adapter's handler takes exactly
 * what the listener hands it: one message someone wrote, read by the SDK's own code for an
 * event its Gateway listener forwards. The SDK's handler is replaced whole, so its HTTP
 * interactions endpoint and its check of a forwarded event, a header compared with the bot
 * token, are gone with it. Nothing else can call this one: the surface gives a platform that
 * listens no public webhook route.
 *
 * The SDK starts a thread on every message that mentions the bot outside one. A reply belongs
 * where the message is, so it starts none, and the message keeps its channel's thread id.
 */
function receiveFromListener(adapter: DiscordAdapter): void {
  const { handleForwardedGatewayEvent } = adapter as unknown as ForwardedEvents;
  Object.assign(adapter, {
    handleWebhook: async (request, options) =>
      handleForwardedGatewayEvent.call(
        adapter,
        { type: "GATEWAY_MESSAGE_CREATE", timestamp: Date.now(), data: await request.json() },
        options,
      ),
    createDiscordThread: async () => ({}),
  } satisfies Pick<Adapter, "handleWebhook"> & { createDiscordThread: () => Promise<object> });
}

/**
 * Room fields the Chat SDK message does not carry, from the thread id, so a message read back as
 * history gets the same as one that arrived. A server is the workspace and a channel the room. A
 * thread is a reply thread of the channel it is in, so the message is filed under the channel
 * and an answer names the thread to go to. The message's own thread id becomes the channel's:
 * it is kept as the room's address, and an answer to a message outside any thread goes there
 * as it is. A direct message is not a room and gets none.
 */
function enrichDiscordRoom(
  raw: unknown,
  base: MessagingInboundMessage,
): Partial<MessagingInboundMessage> {
  const room = base.isDirect ? null : discordThread(base.threadId);
  if (!room?.guildId) return {};
  const message = asRecord(raw) ?? {};
  const author = asRecord(message.author) ?? {};
  // What Discord says was mentioned decides, not a name typed after an `@` in the text.
  const mentionsBot = discordListenerNotes(raw)?.mentionsBot ?? base.mentionsBot === true;
  return {
    threadId: `discord:${room.guildId}:${room.channelId}`,
    workspaceId: room.guildId,
    conversationKey: room.channelId,
    replyThreadId: room.threadId,
    kind: mentionsBot ? "mention" : "ambient",
    mentionsBot,
    fromLabel: displayName(author, message.member) || base.fromLabel,
    ...(author.bot === true || stringField(message, "webhook_id") ? { senderIsBot: true } : {}),
  };
}
