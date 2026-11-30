import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  MessagingInboundMessage,
  MessagingPlatformDescriptor,
  MessagingSurface,
  TeamChatInboundMessage,
  TeamChatMessageKind,
  TeamChatSendRequest,
  TeamChatSendResult,
} from "@rakazo/adapter-kit";
import { providerOfThreadId } from "../chat-sdk-surface.js";

/** Map a Chat SDK inbound message into a team-chat event, or null if empty. */
export function toTeamChatInbound(event: MessagingInboundMessage): TeamChatInboundMessage | null {
  const mediaUrl = event.attachments?.length ? "" : event.mediaUrl?.trim();
  const mediaLine = mediaUrl ? `\n${mediaUrl}` : "";
  const content = `${event.content}${mediaLine}`.trim();
  if (!content && !event.attachments?.length) return null;

  const kind: TeamChatMessageKind = event.isDirect
    ? "direct"
    : (event.kind ?? (looksLikeMention(event.content, event.channelName) ? "mention" : "ambient"));
  const senderLabel = event.fromLabel?.trim();

  return {
    eventId: event.handle,
    workspaceId: event.workspaceId ?? event.provider,
    kind,
    conversationKey: event.conversationKey ?? event.threadId,
    conversationId: event.threadId,
    // A direct conversation has no name of its own, so it takes its person's.
    conversationName: event.channelName ?? ((event.isDirect && senderLabel) || undefined),
    participantNames: event.participantNames?.length
      ? event.participantNames
      : event.participants.length
        ? event.participants
        : undefined,
    replyThreadId: event.replyThreadId ?? null,
    senderId: event.from,
    senderName: senderLabel || event.from,
    senderIsBot: event.senderIsBot,
    content,
    ...(event.attachments?.length ? { attachments: event.attachments } : {}),
  };
}

function looksLikeMention(content: string, channelName: string | null): boolean {
  if (channelName == null && !content.includes("@")) return false;
  return /(^|\s)@[\w.-]+/.test(content);
}

/**
 * Team-chat stores the room conversation id separately from the in-channel reply thread, so
 * outbound sends must recombine them when a reply thread is present. The room's platform says how
 * when it declares it; otherwise the id is `provider:channel:replyThread`, as the Chat SDK writes
 * Slack's (`slack:CHANNEL:threadTs`).
 */
export function resolveMessagingThreadId(
  conversationId: string,
  replyThreadId: string | null,
  platforms: readonly Pick<MessagingPlatformDescriptor, "provider" | "replyThread">[] = [],
): string {
  if (!replyThreadId) return conversationId;
  const provider = providerOfThreadId(conversationId);
  const declared = platforms.find((platform) => platform.provider === provider)?.replyThread;
  if (declared) return declared(conversationId, replyThreadId);
  if (conversationId.endsWith(`:${replyThreadId}`)) return conversationId;
  const parts = conversationId.split(":");
  // provider:channel[:existingTs] → provider:channel:replyThreadId
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return `${parts[0]}:${parts[1]}:${replyThreadId}`;
  }
  return `${conversationId}:${replyThreadId}`;
}

export const TEAM_CHAT_THREAD_HISTORY_LIMIT = 50;
const THREAD_HISTORY_TIMEOUT_MS = 1_000;

export function createMessagingTeamChatHistory(
  messaging: MessagingSurface,
): ((message: TeamChatInboundMessage) => Promise<TeamChatInboundMessage[]>) | undefined {
  const fetchThreadHistory = messaging.fetchThreadHistory?.bind(messaging);
  if (!fetchThreadHistory) return undefined;
  return async (message) => {
    if (!message.replyThreadId) return [];
    const operationId = `team-chat-history:${randomUUID()}`;
    const history = await fetchThreadHistory(
      resolveMessagingThreadId(
        message.conversationId,
        message.replyThreadId,
        messaging.platforms?.(),
      ),
      { before: message.eventId, limit: TEAM_CHAT_THREAD_HISTORY_LIMIT },
      {
        operationId,
        traceId: operationId,
        spaceId: "",
        userId: "",
        signal: AbortSignal.timeout(THREAD_HISTORY_TIMEOUT_MS),
      },
    );
    return history.flatMap((event) => {
      const mapped = toTeamChatInbound(event);
      if (!mapped) return [];
      return [
        {
          ...mapped,
          kind: "ambient" as const,
          workspaceId: message.workspaceId,
          conversationKey: message.conversationKey,
          conversationId: message.conversationId,
          conversationName: message.conversationName,
          replyThreadId: message.replyThreadId,
        },
      ];
    });
  };
}

export function createMessagingTeamChatSender(
  messaging: MessagingSurface,
): (request: TeamChatSendRequest) => Promise<TeamChatSendResult> {
  return async (request) => {
    const operationId = request.idempotencyKey
      ? `team-chat-send:${request.idempotencyKey}`
      : `team-chat-send:${randomUUID()}`;
    const context: AdapterContext = {
      operationId,
      traceId: operationId,
      spaceId: "",
      userId: "",
      signal: new AbortController().signal,
    };
    const sent = await messaging.sendToThread(
      {
        threadId: resolveMessagingThreadId(
          request.conversationId,
          request.replyThreadId,
          messaging.platforms?.(),
        ),
        body: request.content,
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
      },
      context,
    );
    return { handle: sent.handle };
  };
}
