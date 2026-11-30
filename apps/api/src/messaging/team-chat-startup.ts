import type { MessagingInboundMessage } from "@rakazo/adapter-kit";

/** What the message's platform declares about whose rooms it receives. */
export interface TeamChatPlatform {
  homeWorkspaceId?: string | undefined;
  teamRoomsOnly?: boolean | undefined;
}

/**
 * Whether the deployment's team-chat bot answers a room message. A platform's home workspace is
 * the one it has of its own: a room of any other workspace is not the deployment's to answer.
 * A platform whose rooms are team rooms only and that has no home workspace receives the rooms
 * of whoever added its bot, so none is the deployment's: each needs a connection.
 */
export function prefersTeamChatSurface(
  event: Pick<MessagingInboundMessage, "provider" | "workspaceId" | "isDirect">,
  teamChatBotId: string | undefined | null,
  { homeWorkspaceId, teamRoomsOnly }: TeamChatPlatform = {},
): boolean {
  if (event.isDirect || !teamChatBotId) return false;
  if (homeWorkspaceId) return event.workspaceId === homeWorkspaceId;
  if (teamRoomsOnly) return false;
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
