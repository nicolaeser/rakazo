import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { token } = vi.hoisted(() => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return { token: `${part({ alg: "none" })}.${part({ exp: 4_000_000_000 })}.unsigned` };
});
// The connector is a local server. Only signing in for its token would leave this machine.
vi.mock("@chat-adapter/teams", async (original) => {
  const sdk = await original<typeof import("@chat-adapter/teams")>();
  const { ConsoleLogger } = await import("chat");
  return {
    ...sdk,
    createTeamsAdapter: (config: Parameters<typeof sdk.createTeamsAdapter>[0]) =>
      sdk.createTeamsAdapter({
        ...config,
        token: () => token,
        logger: new ConsoleLogger("silent"),
      }),
  };
});

import { encodeThreadId, TeamsFormatConverter } from "@chat-adapter/teams";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import {
  ChatSdkMessagingSurface,
  MessagingSendError,
} from "../../../messaging/chat-sdk-surface.js";
import {
  messagingPlatformsFromEnv,
  splitOutboundBody,
} from "../../../messaging/messaging-platforms.js";
import { createMessagingTeamChatSender } from "../../../messaging/team-chat/team-chat-messaging.js";

const context: AdapterContext = {
  operationId: "op-test",
  traceId: "trace-test",
  spaceId: "",
  userId: "",
  signal: new AbortController().signal,
};

const CHANNEL = "19:channel-1@thread.tacv2";

type Activity = {
  type: string;
  text?: string;
  textFormat?: string;
  attachments?: { contentType: string; contentUrl: string; name: string }[];
};
let requests: { path: string; activity: Activity }[];
let answer: { status: number; body: unknown; headers?: Record<string, string> };

const connector = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    requests.push({ path: decodeURIComponent(request.url ?? ""), activity: JSON.parse(body) });
    response.writeHead(answer.status, {
      "content-type": "application/json",
      connection: "close",
      ...answer.headers,
    });
    response.end(JSON.stringify(answer.body));
  });
});
let serviceUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => connector.listen(0, "127.0.0.1", resolve));
  serviceUrl = `http://127.0.0.1:${(connector.address() as AddressInfo).port}/`;
});
afterAll(() => {
  connector.close();
});

let platform: MessagingPlatform;
let surface: ChatSdkMessagingSurface;

beforeEach(() => {
  requests = [];
  answer = { status: 201, body: { id: "1700000000999" } };
  [platform] = messagingPlatformsFromEnv({
    teamsAppId: "00000000-0000-4000-8000-000000000001",
    teamsAppPassword: "fake-client-secret",
    teamsAppTenantId: "00000000-0000-4000-8000-000000000002",
  }) as [MessagingPlatform];
  surface = new ChatSdkMessagingSurface([platform]);
});
afterEach(() => surface.shutdown());

const channelThread = (root: string) =>
  encodeThreadId({
    conversationId: `${CHANNEL};messageid=${root}`,
    serviceUrl,
    conversationType: "channel",
  });
const personalThread = () =>
  encodeThreadId({ conversationId: "a:personal-1", serviceUrl, conversationType: "personal" });

/** The start of a PNG file: its size, then the image data's chunk header. */
function png(width: number, height: number): Uint8Array {
  const bytes = Buffer.alloc(45);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.write("IDAT", 37, "latin1");
  return bytes;
}

const failure = (send: Promise<unknown>) =>
  send.then(
    () => expect.unreachable("the send went through"),
    (error: unknown) => error as MessagingSendError,
  );

describe("sending to Teams", () => {
  it("replies in the thread a channel message is in, on that channel's own service URL", async () => {
    const send = createMessagingTeamChatSender(surface);

    await send({ conversationId: channelThread("111"), replyThreadId: "222", content: "**Done**" });

    expect(requests).toEqual([
      {
        path: `/v3/conversations/${CHANNEL};messageid=222/activities`,
        activity: expect.objectContaining({
          type: "message",
          text: "**Done**",
          textFormat: "markdown",
        }),
      },
    ]);
  });

  it("keeps the largest part it sends within the size Teams accepts, as it is posted", async () => {
    // The adapter writes a table out again, and one of empty cells grows the most.
    const table = ["|a|b|c|", "|-|-|-|", ...Array.from({ length: 1195 }, () => "||||")].join("\n");

    const parts = splitOutboundBody(platform.outbound, table);
    await surface.sendToThread({ threadId: personalThread(), body: parts[0]! }, context);

    expect(parts).toEqual([table]);
    const posted = requests[0]?.activity.text ?? "";
    expect(posted.length).toBeGreaterThan(2 * table.length);
    // Teams counts a message as UTF-16, and 28 KB is the lowest limit it has documented.
    expect(Buffer.byteLength(posted, "utf16le")).toBeLessThanOrEqual(28_000);
  });

  it("posts a part as it was written when the adapter would render it larger than Teams accepts", async () => {
    // The adapter indents every line of a nested list item by the item's depth: eleven times
    // this part's length, and more the deeper the item.
    const list = `${"- ".repeat(10)}a\n${"b\n".repeat(2_980)}`;

    const parts = splitOutboundBody(platform.outbound, list);
    await surface.sendToThread({ threadId: personalThread(), body: parts[0]! }, context);

    expect(parts).toEqual([list]);
    expect(requests.map(({ activity }) => activity.text)).toEqual([list]);
    expect(Buffer.byteLength(list, "utf16le")).toBeLessThanOrEqual(28_000);
  });

  it("posts a Markdown image as a link, which the adapter would otherwise leave out", async () => {
    await surface.sendToThread(
      { threadId: personalThread(), body: "See ![the chart](https://example.com/chart.png)." },
      context,
    );

    expect(requests[0]?.activity.text).toBe("See [the chart](https://example.com/chart.png).");
  });

  it("sends a reply as the text it was written as when its Markdown is nested too deep to render", async () => {
    // How deep that is depends on the stack at hand, so the adapter's renderer is made to overflow.
    vi.spyOn(TeamsFormatConverter.prototype, "fromAst").mockImplementationOnce(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });

    await surface.sendToThread({ threadId: personalThread(), body: "- - - **a**" }, context);

    expect(requests.map(({ activity }) => activity.text)).toEqual(["- - - **a**"]);
  });

  it.each([
    ["gives up on a message the connector refuses", 403, "BotNotInConversationRoster", true],
    [
      "tries again when the connector rejects the bot's credentials",
      401,
      "BotNotRegistered",
      false,
    ],
  ])("%s", async (_name, status, code, permanent) => {
    answer = { status, body: { error: { code, message: "refused" } } };

    const error = await failure(
      surface.sendToThread({ threadId: personalThread(), body: "hello" }, context),
    );

    expect(error).toBeInstanceOf(MessagingSendError);
    expect(error.permanent).toBe(permanent);
  });

  it("waits as long as a throttling connector asks before the next try", async () => {
    answer = {
      status: 429,
      body: { error: { code: "Throttled", message: "Too many requests" } },
      headers: { "retry-after": "7" },
    };

    const error = await failure(
      surface.sendToThread({ threadId: personalThread(), body: "hello" }, context),
    );

    expect(error).toMatchObject({ permanent: false, retryAfterMs: 7_000 });
  });

  it("posts a small picture inline", async () => {
    const data = png(640, 480);

    await surface.sendToThread(
      {
        threadId: personalThread(),
        body: "",
        attachment: { name: "chart.png", mimeType: "image/png", data },
      },
      context,
    );

    expect(requests[0]?.activity.attachments).toEqual([
      {
        contentType: "image/png",
        contentUrl: `data:image/png;base64,${Buffer.from(data).toString("base64")}`,
        name: "chart.png",
      },
    ]);
  });

  it.each([
    ["a document", { name: "report.pdf", mimeType: "application/pdf", data: new Uint8Array(8) }],
    [
      "a picture larger than Teams shows",
      { name: "screen.png", mimeType: "image/png", data: png(1920, 1080) },
    ],
  ])("refuses %s without posting it", async (_name, attachment) => {
    const error = await failure(
      surface.sendToThread({ threadId: personalThread(), body: "", attachment }, context),
    );

    expect(error).toMatchObject({ permanent: true });
    expect(requests).toEqual([]);
  });

  it("shows typing in a chat, and sends nothing to a channel, which has no typing indicator", async () => {
    await surface.acknowledge(channelThread("111"), "1700000000001", context);
    expect(requests).toEqual([]);

    await surface.acknowledge(personalThread(), "1700000000001", context);
    expect(requests.map(({ activity }) => activity.type)).toEqual(["typing"]);
  });
});
