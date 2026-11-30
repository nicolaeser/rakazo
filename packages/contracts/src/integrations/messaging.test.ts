import { expect, it } from "vitest";
import { MessagingInstallationsStatusSchema } from "./messaging.js";

it("reads an older server's workspace status, which lists no chat apps", () => {
  const older = { available: true, personalLinkAvailable: false, installations: [] };
  expect(MessagingInstallationsStatusSchema.parse(older)).toEqual(older);
});
