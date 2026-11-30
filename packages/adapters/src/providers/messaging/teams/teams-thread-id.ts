/**
 * The Teams adapter's thread ids, read without loading its SDK:
 * `teams:<conversation id>:<service URL>[:<conversation type>]`, the first two base64url. A
 * channel's conversation id ends in `;messageid=<id>`, the message its thread starts at.
 */
const THREAD_ROOT = /;messageid=(\d+)/;

export interface TeamsThread {
  /** The channel or chat, the same for every thread in it. */
  roomId: string;
  /** The message a channel thread starts at; null in a chat, which has no threads. */
  rootMessageId: string | null;
  isChannel: boolean;
}

export function teamsThread(threadId: string): TeamsThread {
  const [, conversation = "", , conversationType] = threadId.split(":");
  const conversationId = Buffer.from(conversation, "base64url").toString();
  const roomId = conversationId.replace(THREAD_ROOT, "");
  // Without a stated type the adapter reads the id itself, as it did before it wrote one.
  const isChannel =
    conversationType === "channel" ||
    (conversationType === undefined && roomId.endsWith("@thread.tacv2"));
  return {
    roomId,
    rootMessageId: isChannel ? (THREAD_ROOT.exec(conversationId)?.[1] ?? null) : null,
    isChannel,
  };
}

/** The id of a channel's thread, keeping the service URL of the thread id it was read from. */
export function teamsReplyThread(threadId: string, replyThreadId: string): string {
  const { roomId, isChannel } = teamsThread(threadId);
  if (!isChannel) return threadId;
  const [provider, , ...rest] = threadId.split(":");
  const conversation = Buffer.from(`${roomId};messageid=${replyThreadId}`).toString("base64url");
  return [provider, conversation, ...rest].join(":");
}
