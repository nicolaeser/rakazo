import type { MessagingInboundMessage } from "@rakazo/adapter-kit";

/**
 * Whether the deployment's team-chat bot answers a room message. `homeWorkspaceId` is the one
 * workspace the message's platform has of its own, when it declares one: a room of any other
 * workspace is not the deployment's to answer.
 */
export function prefersTeamChatSurface(
  event: Pick<MessagingInboundMessage, "provider" | "workspaceId" | "isDirect">,
  teamChatBotId: string | undefined | null,
  homeWorkspaceId?: string,
): boolean {
  if (event.isDirect || !teamChatBotId) return false;
  if (homeWorkspaceId) return event.workspaceId === homeWorkspaceId;
  return (
    event.provider === "slack" ||
    event.provider === "teamchat-emulator" ||
    Boolean(event.workspaceId)
  );
}

export function settleWithTimeout(
  task: Promise<unknown> | undefined,
  timeoutMs: number,
): Promise<"done" | "timeout"> {
  if (!task) return Promise.resolve("done");
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task.then(
      () => "done" as const,
      () => "done" as const,
    ),
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
