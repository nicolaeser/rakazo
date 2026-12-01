// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

const complete = vi.hoisted(() => vi.fn());

vi.mock("../../lib/query/rpc", () => ({ rpc: { messaging: { installations: { complete } } } }));
vi.mock("../../components/PageLoading", () => ({ PageLoading: () => <div>Loading</div> }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
}));

import { MessagingInstallCallbackPage } from "./MessagingInstallCallback";

afterEach(() => {
  document.body.innerHTML = "";
  complete.mockReset();
});

async function render(url: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    createRoot(container).render(
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/messaging/:provider/callback" element={<MessagingInstallCallbackPage />} />
          <Route path="/app" element={<div>App</div>} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return container;
}

it("finishes the install as the signed-in user and opens messaging settings", async () => {
  complete.mockResolvedValue({ ok: true });
  const container = await render("/messaging/slack/callback?state=fake-state&code=fake-code");
  expect(complete).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledWith({ state: "fake-state", code: "fake-code" });
  expect(container.textContent).toBe("App");
});

it("says only that it could not connect when the server fails", async () => {
  complete.mockRejectedValue(
    new ORPCError("INTERNAL_SERVER_ERROR", { status: 500, message: "Internal server error" }),
  );
  const container = await render("/messaging/slack/callback?state=fake-state&code=fake-code");
  expect(container.textContent).toBe("Could not connectReturn to Rakazo");
});

it("says why the server refused the connection", async () => {
  const reason = "Only a server admin can connect this organization.";
  complete.mockRejectedValue(new ORPCError("FORBIDDEN", { status: 403, message: reason }));
  const container = await render("/messaging/teams/callback?state=fake-state&code=fake-code");
  expect(container.textContent).toBe(`${reason}Return to Rakazo`);
});

it("does not call the API when the chat app returns without a code", async () => {
  // A cancelled sign-in comes back with an error and its description in place of the code.
  const container = await render(
    "/messaging/teams/callback?error=access_denied&error_description=cancelled&state=fake-state",
  );
  expect(complete).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Could not connect");
});
