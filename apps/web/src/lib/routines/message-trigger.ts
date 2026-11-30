import { t } from "@lingui/core/macro";
import type { ROUTINE_MESSAGE_APPS, RoutineMessageApp } from "@rakazo/core";
import { isRoutineMessageApp } from "@rakazo/core";

/** A message trigger's name: the chat app it starts from, or a message event from another. */
export function messageTriggerLabel(provider: string): string {
  const labels: Record<RoutineMessageApp, string> = {
    slack: t`Slack message`,
    teams: t`Teams message`,
    discord: t`Discord message`,
  };
  return isRoutineMessageApp(provider) ? labels[provider] : t`Message event`;
}

/** Why the trigger menu offers the first chat app unavailable: this deployment has none of them. */
export function messageTriggerUnavailable(provider: (typeof ROUTINE_MESSAGE_APPS)[0]): string {
  const reasons: Record<typeof provider, string> = { slack: t`Slack not enabled` };
  return reasons[provider];
}
