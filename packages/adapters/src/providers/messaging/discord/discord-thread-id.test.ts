import { describe, expect, it } from "vitest";
import { discordReplyThread, discordThread } from "./discord-thread-id.js";

const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const THREAD = "100000000000000003";

describe("discordThread", () => {
  it("reads a server channel", () => {
    expect(discordThread(`discord:${GUILD}:${CHANNEL}`)).toEqual({
      guildId: GUILD,
      channelId: CHANNEL,
      threadId: null,
    });
  });

  it("reads a thread in a server channel", () => {
    expect(discordThread(`discord:${GUILD}:${CHANNEL}:${THREAD}`)).toEqual({
      guildId: GUILD,
      channelId: CHANNEL,
      threadId: THREAD,
    });
  });

  it("reads a direct message as a channel in no server", () => {
    expect(discordThread(`discord:@me:${CHANNEL}`)).toEqual({
      guildId: null,
      channelId: CHANNEL,
      threadId: null,
    });
  });

  it.each([
    ["another platform's id", `slack:${GUILD}:${CHANNEL}`],
    ["no channel", `discord:${GUILD}`],
    ["a server that is not an id", `discord:everyone:${CHANNEL}`],
    ["a channel that is not an id", `discord:${GUILD}:general`],
    ["a thread that is not an id", `discord:${GUILD}:${CHANNEL}:../messages`],
    ["an empty thread", `discord:${GUILD}:${CHANNEL}:`],
    ["a part too many", `discord:${GUILD}:${CHANNEL}:${THREAD}:${THREAD}`],
    ["an id longer than 64 bits", `discord:${GUILD}:${CHANNEL}0000`],
    ["nothing", ""],
  ])("reads %s as no thread of its own", (_, threadId) => {
    expect(discordThread(threadId)).toBeNull();
  });
});

describe("discordReplyThread", () => {
  it("addresses a thread under the channel it is in", () => {
    expect(discordReplyThread(`discord:${GUILD}:${CHANNEL}`, THREAD)).toBe(
      `discord:${GUILD}:${CHANNEL}:${THREAD}`,
    );
  });

  it("addresses another thread of the same channel from a thread id seen in it", () => {
    const other = "100000000000000004";
    expect(discordReplyThread(`discord:${GUILD}:${CHANNEL}:${THREAD}`, other)).toBe(
      `discord:${GUILD}:${CHANNEL}:${other}`,
    );
  });

  it("leaves a direct message as it is, which has no threads", () => {
    expect(discordReplyThread(`discord:@me:${CHANNEL}`, THREAD)).toBe(`discord:@me:${CHANNEL}`);
  });

  it.each([
    ["a reply thread that is not an id", `discord:${GUILD}:${CHANNEL}`, "1700000000.000100"],
    ["an id the adapter did not write", `discord:${GUILD}`, THREAD],
  ])("leaves the id as it is for %s", (_, threadId, replyThreadId) => {
    expect(discordReplyThread(threadId, replyThreadId)).toBe(threadId);
  });
});
