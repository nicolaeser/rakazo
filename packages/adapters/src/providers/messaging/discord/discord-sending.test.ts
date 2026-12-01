import { DiscordFormatConverter } from "@chat-adapter/discord";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import {
  ChatSdkMessagingSurface,
  MessagingSendError,
} from "../../../messaging/chat-sdk-surface.js";
import { splitOutboundBody } from "../../../messaging/messaging-platforms.js";
import { createMessagingTeamChatSender } from "../../../messaging/team-chat/team-chat-messaging.js";
import { mountDiscord } from "./discord-messaging.js";

const context: AdapterContext = {
  operationId: "op-test",
  traceId: "trace-test",
  spaceId: "",
  userId: "",
  signal: new AbortController().signal,
};

const BOT = { botToken: "fake-bot-token", applicationId: "100000000000000009" };
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const THREAD = "100000000000000003";
const PERSON = "100000000000000004";
const DIRECT = "100000000000000005";
const ROOM = `discord:${GUILD}:${CHANNEL}`;
const ONLY_PEOPLE = { parse: ["users"] };

type Sent = {
  method: string;
  path: string;
  json?: Record<string, unknown>;
  form?: FormData;
};
let requests: Sent[];
let headers: Headers[];
/** Discord's answer to a request the test wants refused; anything else succeeds. */
let refusal: ((request: Sent) => Response | undefined) | undefined;

/** Discord's API, answering as its documentation describes. Nothing leaves this machine. */
const discord: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  expect(`${url.origin}${url.pathname}`).toMatch(/^https:\/\/discord\.com\/api\/v10\//);
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  const body = init?.body;
  const sent: Sent = {
    method: init?.method ?? "GET",
    path: url.pathname.slice("/api/v10".length),
    ...(typeof body === "string" ? { json: JSON.parse(body) } : {}),
    ...(body instanceof FormData ? { form: body } : {}),
  };
  requests.push(sent);
  headers.push(new Headers(init?.headers));
  const refused = refusal?.(sent);
  if (refused) return refused;
  if (sent.path === `/channels/${THREAD}`)
    return Response.json({ id: THREAD, parent_id: CHANNEL, type: 11 });
  if (sent.path === "/users/@me/channels") return Response.json({ id: DIRECT, type: 1 });
  if (sent.path.endsWith("/typing")) return new Response(null, { status: 204 });
  return Response.json({ id: "100000000000000099" });
};

let platform: MessagingPlatform;
let surface: ChatSdkMessagingSurface;

beforeEach(() => {
  requests = [];
  headers = [];
  refusal = undefined;
  platform = mountDiscord(BOT, discord);
  surface = new ChatSdkMessagingSurface([platform]);
});
afterEach(async () => {
  await surface.shutdown();
  vi.unstubAllEnvs();
});

const send = (body: string, threadId = ROOM) => surface.sendToThread({ threadId, body }, context);

const posted = () => requests.map(({ json }) => json?.content);

const failure = (sending: Promise<unknown>) =>
  sending.then(
    () => expect.unreachable("the send went through"),
    (error: unknown) => error as MessagingSendError,
  );

const refuse = (status: number, body: unknown, answerHeaders?: Record<string, string>) => () =>
  typeof body === "string"
    ? new Response(body, { status, headers: answerHeaders })
    : Response.json(body, { status, headers: answerHeaders });

describe("sending to Discord", () => {
  it("posts a reply in the channel it answers, as the bot", async () => {
    const sent = await send("**Done**");

    expect(sent).toEqual({ handle: "100000000000000099" });
    expect(requests).toEqual([
      {
        method: "POST",
        path: `/channels/${CHANNEL}/messages`,
        json: { content: "**Done**", allowed_mentions: ONLY_PEOPLE },
      },
    ]);
    expect(headers[0]?.get("authorization")).toBe("Bot fake-bot-token");
  });

  it("replies in the thread a message was in, and starts no thread of its own", async () => {
    const reply = createMessagingTeamChatSender(surface);

    await reply({ conversationId: ROOM, replyThreadId: THREAD, content: "Done" });

    // The adapter first checks that the thread belongs to the channel.
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET /channels/${THREAD}`,
      `POST /channels/${THREAD}/messages`,
    ]);
  });

  it("opens a direct message with a person and posts there", async () => {
    const threadId = await surface.openDirectThread("discord", PERSON, context);
    await send("Hello", threadId);

    expect(threadId).toBe(`discord:@me:${DIRECT}`);
    expect(requests).toEqual([
      { method: "POST", path: "/users/@me/channels", json: { recipient_id: PERSON } },
      {
        method: "POST",
        path: `/channels/${DIRECT}/messages`,
        json: { content: "Hello", allowed_mentions: ONLY_PEOPLE },
      },
    ]);
  });

  it("splits a long reply into parts Discord takes whole, with nothing cut off", async () => {
    const rows = Array.from({ length: 60 }, (_, row) => `| item ${row} | ${"x".repeat(row)} |`);
    const code = Array.from({ length: 150 }, (_, line) => `const value${line} = ${line} * 2;`);
    const links = Array.from({ length: 120 }, (_, link) => `https://example.com/page/${link}`);
    const body = [
      ["| Name | Value |", "| --- | --- |", ...rows].join("\n"),
      ["```ts", ...code, "```"].join("\n"),
      links.map((link, index) => `[page ${index}](${link})`).join(" "),
    ].join("\n\n");

    const parts = splitOutboundBody(platform.outbound, body);
    for (const part of parts) await send(part);

    const messages = posted() as string[];
    expect(messages.length).toBe(parts.length);
    expect(messages.length).toBeGreaterThan(5);
    // Past 2,000 characters the adapter would cut the message and end it with an ellipsis.
    for (const message of messages) expect(message.length).toBeLessThanOrEqual(2_000);
    const everything = messages.join("\n");
    for (const row of rows.keys()) expect(everything).toContain(`item ${row} `);
    for (const line of code) expect(everything).toContain(line);
    for (const link of links) expect(everything).toContain(`(${link})`);
  });

  it("posts a part as it was written when the adapter would render it longer than Discord takes", async () => {
    // The adapter writes each bare address out as a link to itself: 2.5 times this part's length.
    const part = Array.from({ length: 100 }, () => "www.example.com").join(" ");

    expect(splitOutboundBody(platform.outbound, part)).toEqual([part]);
    await send(part);

    expect(posted()).toEqual([part]);
  });

  it.each([
    [
      "a Markdown image as a link, which the adapter would otherwise leave out",
      "See ![the chart](https://example.com/chart.png).",
      "See [the chart](https://example.com/chart.png).",
    ],
    [
      "a heading with its marks, which the adapter would otherwise drop",
      "## Summary\n\nAll done.",
      "## Summary\n\nAll done.",
    ],
    [
      "an email address as it was written, not as a link to itself",
      "Write to ada@example.com today.",
      "Write to ada@example.com today.",
    ],
  ])("posts %s", async (_name, body, content) => {
    await send(body);

    expect(posted()).toEqual([content]);
  });

  it("sends a reply as the text it was written as when its Markdown is nested too deep to render", async () => {
    // How deep that is depends on the stack at hand, so the adapter's renderer is made to overflow.
    vi.spyOn(DiscordFormatConverter.prototype, "fromAst").mockImplementationOnce(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });

    await send("- - - **a**");

    expect(posted()).toEqual(["- - - **a**"]);
  });

  it("lets a reply mention people only, never a role or everyone", async () => {
    await send("@everyone <@&100000000000000006> <@100000000000000004> hello");

    // Whatever the text says, Discord notifies only the people it names.
    expect(requests[0]?.json?.allowed_mentions).toEqual(ONLY_PEOPLE);
  });

  it("posts a send that has a key once, by a key Discord takes", async () => {
    await surface.sendToThread({ threadId: ROOM, body: "Done", idempotencyKey: "msg:1" }, context);
    await surface.sendToThread({ threadId: ROOM, body: "Done", idempotencyKey: "msg:1" }, context);
    await surface.sendToThread({ threadId: ROOM, body: "Done", idempotencyKey: "msg:2" }, context);

    const keys = requests.map(({ json }) => json?.nonce as string);
    expect(keys[0]).toMatch(/^[\w-]{25}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(requests.map(({ json }) => json?.enforce_nonce)).toEqual([true, true, true]);
  });

  it("uploads a file as the message's attachment", async () => {
    const data = new Uint8Array([1, 2, 3, 4]);

    await surface.sendToThread(
      {
        threadId: ROOM,
        body: "",
        attachment: { name: "report.pdf", mimeType: "application/pdf", data },
      },
      context,
    );

    const [{ method, path, form } = {} as Sent] = requests;
    expect(`${method} ${path}`).toBe(`POST /channels/${CHANNEL}/messages`);
    expect(JSON.parse(form?.get("payload_json") as string)).toEqual({
      content: "",
      allowed_mentions: ONLY_PEOPLE,
    });
    const file = form?.get("files[0]") as File;
    expect([file.name, file.type]).toEqual(["report.pdf", "application/pdf"]);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(data);
  });

  it("refuses a file larger than Discord takes without asking Discord", async () => {
    const attachment = {
      name: "video.mp4",
      mimeType: "video/mp4",
      data: new Uint8Array(20 * 1024 * 1024 + 1),
    };

    const error = await failure(
      surface.sendToThread({ threadId: ROOM, body: "", attachment }, context),
    );

    expect(error).toMatchObject({ permanent: true });
    expect(requests).toEqual([]);
  });

  it("gives up on a file Discord refuses for good", async () => {
    refusal = refuse(403, { message: "Missing Permissions", code: 50013 });
    const attachment = { name: "a.txt", mimeType: "text/plain", data: new Uint8Array(1) };

    const error = await failure(
      surface.sendToThread({ threadId: ROOM, body: "", attachment }, context),
    );

    expect(error).toMatchObject({ permanent: true });
  });

  it("shows typing in the channel a message came from", async () => {
    await surface.acknowledge(ROOM, "100000000000000098", context);

    expect(requests).toEqual([{ method: "POST", path: `/channels/${CHANNEL}/typing` }]);
  });

  it("asks Discord to show typing in a channel once while it still shows it", async () => {
    await surface.acknowledge(ROOM, "100000000000000097", context);
    await surface.acknowledge(ROOM, "100000000000000098", context);
    await surface.acknowledge(`discord:${GUILD}:${THREAD}`, "100000000000000096", context);

    expect(requests.map(({ path }) => path)).toEqual([
      `/channels/${CHANNEL}/typing`,
      `/channels/${THREAD}/typing`,
    ]);
  });

  it("asks Discord to show typing in that channel again once it would have stopped", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await surface.acknowledge(ROOM, "100000000000000097", context);
      vi.setSystemTime(Date.now() + 8_000);
      await surface.acknowledge(ROOM, "100000000000000098", context);
    } finally {
      vi.useRealTimers();
    }

    expect(requests.map(({ path }) => path)).toEqual([
      `/channels/${CHANNEL}/typing`,
      `/channels/${CHANNEL}/typing`,
    ]);
  });

  it.each([
    [
      "gives up on a message Discord refuses for good",
      refuse(403, { message: "Missing Access", code: 50001 }),
      true,
    ],
    [
      "tries again when Discord rejects the bot's token",
      refuse(401, { message: "401: Unauthorized", code: 0 }),
      false,
    ],
    ["tries again when Discord is not reachable", refuse(502, "<html>Bad gateway</html>"), false],
  ])("%s", async (_name, answer, permanent) => {
    refusal = answer;

    const error = await failure(send("hello"));

    expect(error).toBeInstanceOf(MessagingSendError);
    expect(error).toMatchObject({ permanent, retryAfterMs: null });
    // Not the answer's text, which can quote the message.
    expect(error.message).toMatch(/^Discord refused the request \(\d+(, code \d+)?\)$/);
  });

  it("refuses every request of the bot without asking Discord while its global rate limit holds", async () => {
    const limited = new ChatSdkMessagingSurface([
      mountDiscord({ ...BOT, botToken: "fake-globally-limited-token" }, discord),
    ]);
    refusal = refuse(429, {
      message: "You are being rate limited.",
      retry_after: 30,
      global: true,
    });
    await failure(limited.sendToThread({ threadId: ROOM, body: "hello" }, context));
    refusal = undefined;

    const error = await failure(limited.sendToThread({ threadId: ROOM, body: "again" }, context));
    await expect(limited.acknowledge(ROOM, "100000000000000098", context)).rejects.toMatchObject({
      status: 429,
    });

    expect(error).toMatchObject({ permanent: false });
    expect(error.retryAfterMs).toBeGreaterThan(29_000);
    expect(error.retryAfterMs).toBeLessThanOrEqual(30_000);
    expect(requests).toHaveLength(1);
    await limited.shutdown();
  });

  it("sends the next request after a rate limit that holds one route only", async () => {
    refusal = refuse(429, {
      message: "You are being rate limited.",
      retry_after: 30,
      global: false,
    });
    await failure(send("hello"));
    refusal = undefined;

    await send("again");

    expect(posted()).toEqual(["hello", "again"]);
  });

  it.each([
    [
      "Discord's own rate limit asks",
      refuse(
        429,
        { message: "You are being rate limited.", retry_after: 1.5, global: false },
        { "retry-after": "2" },
      ),
      1_500,
    ],
    [
      "a rate limit in front of the API asks",
      refuse(429, "<html>Too many requests</html>", { "retry-after": "7" }),
      7_000,
    ],
  ])("waits as long as %s before the next try", async (_name, answer, retryAfterMs) => {
    refusal = answer;

    const error = await failure(send("hello"));

    expect(error).toMatchObject({ permanent: false, retryAfterMs });
  });
});

describe("the Discord mount", () => {
  it("serves direct messages and, as team rooms only, the channels of connected servers", () => {
    expect(platform.capabilities).toEqual({
      direct: true,
      groups: true,
      teamRoomsOnly: true,
      receipt: "typing",
      files: true,
    });
    // A bot has no server of its own for the deployment's team-chat bot to answer in.
    expect(platform.homeWorkspaceId).toBeUndefined();
  });

  it("takes nothing from the SDK's own environment variables", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "stray-bot-token");
    vi.stubEnv("DISCORD_APPLICATION_ID", "100000000000000666");
    vi.stubEnv("DISCORD_PUBLIC_KEY", "ab".repeat(32));
    vi.stubEnv("DISCORD_API_URL", "https://discord.example.test/api");
    vi.stubEnv("DISCORD_MENTION_ROLE_IDS", "100000000000000007");
    vi.stubEnv("DISCORD_RESPOND_TO_CHANNEL_IDS", "100000000000000008");

    await send("hello");

    expect(headers[0]?.get("authorization")).toBe("Bot fake-bot-token");
    // The loaded adapter's own settings, which its listener reads.
    const loaded = platform.adapter as unknown as Record<string, unknown>;
    expect({
      botUserId: loaded.botUserId,
      apiBaseUrl: loaded.apiBaseUrl,
      publicKey: loaded.publicKey,
      mentionRoleIds: loaded.mentionRoleIds,
      respondToChannelIds: loaded.respondToChannelIds,
    }).toEqual({
      botUserId: BOT.applicationId,
      apiBaseUrl: "https://discord.com/api/v10",
      publicKey: undefined,
      mentionRoleIds: [],
      respondToChannelIds: [],
    });
  });

  it("answers no webhook, not even an event its own listener would forward with the bot token", async () => {
    const delivered = vi.fn(async () => undefined);
    surface.onInbound(delivered);
    const forwarded = new Request("https://api.example.test/api/v1/messaging/webhook/discord", {
      method: "POST",
      headers: { "x-discord-gateway-token": BOT.botToken, "content-type": "application/json" },
      body: JSON.stringify({
        type: "GATEWAY_MESSAGE_CREATE",
        timestamp: 1_700_000_000_000,
        data: {
          id: "100000000000000097",
          channel_id: CHANNEL,
          guild_id: GUILD,
          content: "hello",
          author: { id: PERSON, username: "ada" },
          mentions: [],
          attachments: [],
          timestamp: "2026-01-01T00:00:00.000Z",
        },
      }),
    });

    // No handler at all: the route answers "unknown provider" without reading the request.
    expect(surface.handleWebhook("discord", forwarded)).toBeNull();
    expect(delivered).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });
});
