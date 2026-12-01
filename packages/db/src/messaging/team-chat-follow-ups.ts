import type { Prisma } from "../database/client.js";
import { isTeamChatRunClientNonce, teamChatRunClientNonce } from "./messaging.js";

/**
 * Gives a run that answers messages which waited in a team-chat conversation the place of the
 * newest one, the message it starts from: its answer goes where that message's would have gone,
 * and the others are answered with it. `sourceNonces` are its messages' run nonces, oldest first.
 * A run anywhere else, or one for messages that did not wait, is left as it is.
 */
export async function answerWaitingTeamChatMessages(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runId: string; sourceNonces: ReadonlyArray<string | null> },
): Promise<void> {
  const sourceNonce = input.sourceNonces.at(-1);
  if (!isTeamChatRunClientNonce(sourceNonce)) return;
  const thread = await tx.thread.findUnique({
    where: { id: input.threadId },
    select: { externalConversation: { select: { id: true, provider: true } } },
  });
  const conversation = thread?.externalConversation;
  if (!conversation) return;
  const prefix = teamChatRunClientNonce(conversation.provider, "");
  if (!sourceNonce?.startsWith(prefix)) return;
  const source = sourceNonce.slice(prefix.length);
  const eventIds = input.sourceNonces.flatMap((nonce) =>
    nonce?.startsWith(prefix) ? [nonce.slice(prefix.length)] : [],
  );
  const waiting = await tx.externalMessage.findMany({
    where: {
      externalConversationId: conversation.id,
      providerEventId: { in: eventIds },
      status: "waiting",
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  await tx.externalMessage.updateMany({
    where: {
      externalConversationId: conversation.id,
      providerEventId: source,
      // A run that was cancelled before it answered, such as one that never started, hands on.
      OR: [{ status: "waiting" }, { status: "running", run: { status: "cancelled" } }],
    },
    data: {
      status: "running",
      runId: input.runId,
      batchContext: JSON.stringify({ messageIds: waiting.map(({ id }) => id) }),
    },
  });
}
