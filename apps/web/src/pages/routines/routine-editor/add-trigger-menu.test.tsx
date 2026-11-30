// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RoutineDraftState } from "../../../lib/routines/routine-draft";
import { emptyRoutineDraftState, emptyWatchDraft } from "../../../lib/routines/routine-draft";
import { AddTriggerMenu } from "./add-trigger-menu";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
      "message" in strings ? strings.message : String.raw(strings, ...values),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

/** Opens the menu for `draft` on a deployment with `messageProviders`, and returns its items. */
async function openMenu(
  draft: RoutineDraftState,
  messageProviders: string[],
  onChange: (next: RoutineDraftState) => void = vi.fn(),
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <AddTriggerMenu
        draft={draft}
        onChange={onChange}
        fieldId="routine"
        messageProviders={messageProviders}
        emailAvailable
        webhookConfigured
        onEnsureWebhook={async () => undefined}
      />,
    ),
  );
  const button = [...document.querySelectorAll("button")].find((node) =>
    node.textContent?.includes("Add trigger"),
  )!;
  await act(async () => button.click());
  return {
    item: (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) =>
        node.textContent?.includes(label),
      ),
    unmount: () => act(async () => root.unmount()),
  };
}

it.each([
  ["When something changes", { watch: emptyWatchDraft() }],
  ["Email", { emailSenders: "owner" }],
  ["Slack message", { messageProvider: "slack" }],
  ["Teams message", { messageProvider: "teams" }],
  ["Git event", { githubEnabled: true }],
  ["Webhook", { webhookEnabled: true }],
])(
  "turns Use my computer off when %s is added, since the server refuses it then",
  async (label, added) => {
    const draft = { ...emptyRoutineDraftState(), useComputer: true };
    const onChange = vi.fn();
    const menu = await openMenu(draft, ["slack", "teams"], onChange);
    await act(async () => menu.item(label)!.click());
    expect(onChange).toHaveBeenCalledWith({ ...draft, ...added, useComputer: false });
    await menu.unmount();
  },
);

it("offers only the chat apps this deployment has, and the first as not enabled when it has none", async () => {
  const teamsOnly = await openMenu(emptyRoutineDraftState(), ["teams", "telegram"]);
  expect(teamsOnly.item("Teams message")?.hasAttribute("data-disabled")).toBe(false);
  expect(teamsOnly.item("Slack message")).toBeUndefined();
  await teamsOnly.unmount();

  const none = await openMenu(emptyRoutineDraftState(), ["telegram"]);
  expect(none.item("Slack message")?.hasAttribute("data-disabled")).toBe(true);
  expect(none.item("Slack message")?.getAttribute("aria-describedby")).toBeTruthy();
  expect(document.body.textContent).toContain("Slack not enabled");
  await none.unmount();
});

it("starts a routine from one chat app at a time", async () => {
  const menu = await openMenu({ ...emptyRoutineDraftState(), messageProvider: "slack" }, [
    "slack",
    "teams",
  ]);
  expect(menu.item("Teams message")?.hasAttribute("data-disabled")).toBe(true);
  await menu.unmount();
});
