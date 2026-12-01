import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { DiscordApiError } from "./discord-api.js";
import { DiscordWorkspaceAuthorizer } from "./discord-workspace-authorizer.js";

const GUILD = "100000000000000001";
const config = {
  applicationId: "100000000000000009",
  clientSecret: "fake-client-secret",
  botToken: "fake-bot-token",
  redirectUri: "https://api.example.test/api/v1/messaging/install/discord/callback",
};

/** Discord's answer to a code for a bot that was added to a server. */
const added = (guild: unknown = { id: GUILD, name: " Ada's server " }) =>
  Response.json({
    token_type: "Bearer",
    access_token: "fake-access-token",
    refresh_token: "fake-refresh-token",
    expires_in: 604800,
    scope: "",
    guild,
  });

function discord(answer: () => Response | Promise<Response>) {
  return vi.fn<typeof fetch>(async () => answer());
}

it("asks Discord to add the bot with a code, and for no more than the bot needs", () => {
  const url = new URL(new DiscordWorkspaceAuthorizer(config).authorizeUrl("nonce"));

  expect(`${url.origin}${url.pathname}`).toBe("https://discord.com/oauth2/authorize");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: config.applicationId,
    response_type: "code",
    redirect_uri: config.redirectUri,
    // Nothing of the person's account is asked for.
    scope: "bot",
    // View channels, send messages, attach files, read message history, send in threads.
    permissions: String(1024 + 2048 + 32768 + 65536 + 274877906944),
    state: "nonce",
  });
});

it("exchanges the code for the server the bot was added to", async () => {
  const fetcher = discord(added);

  const connected = await new DiscordWorkspaceAuthorizer(config, fetcher).exchange("fake-code");

  // The server id is the workspace and the only thing sealed: no token is kept.
  expect(connected).toEqual({
    workspaceId: GUILD,
    workspaceName: "Ada's server",
    credential: GUILD,
  });
  expect(JSON.stringify(connected)).not.toContain("fake-");
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, request] = fetcher.mock.calls[0]!;
  expect(url).toBe("https://discord.com/api/oauth2/token");
  expect(request?.method).toBe("POST");
  // The application signs in with HTTP Basic, and the form names no server.
  expect(request?.headers).toEqual({
    authorization: `Basic ${Buffer.from("100000000000000009:fake-client-secret").toString("base64")}`,
  });
  expect(Object.fromEntries(request?.body as URLSearchParams)).toEqual({
    grant_type: "authorization_code",
    code: "fake-code",
    redirect_uri: config.redirectUri,
  });
});

it("refuses a code Discord no longer accepts, or issued to another application, as one to start over", async () => {
  const fetcher = discord(() =>
    Response.json(
      { error: "invalid_grant", error_description: 'Invalid "code" in request.' },
      { status: 400 },
    ),
  );

  const failure = new DiscordWorkspaceAuthorizer(config, fetcher).exchange("fake-code");

  await expect(failure).rejects.toBeInstanceOf(MessagingInstallRefusedError);
  await expect(failure).rejects.toThrow(/^This sign-in expired. Start it again.$/);
});

it.each([
  ["no server, as for a code that added no bot", () => added(null)],
  ["a server without an id", () => added({ name: "Ada's server" })],
  ["a server id that is not one", () => added({ id: "../../users/@me", name: "x" })],
  ["a server id written as a number", () => added({ id: Number(GUILD), name: "x" })],
  [
    "a refusal it does not recognise",
    () => Response.json({ error: "invalid_client" }, { status: 401 }),
  ],
  [
    "a server error carrying a refusal",
    () => Response.json({ error: "invalid_grant" }, { status: 503 }),
  ],
  [
    "a server on an answer that is not a success",
    () => Response.json({ guild: { id: GUILD, name: "x" } }, { status: 500 }),
  ],
  ["an answer that is not JSON", () => new Response("fake-access-token <html>")],
  [
    "a network failure",
    (): Response => {
      throw new TypeError("fetch failed");
    },
  ],
])("keeps an answer with %s a fault", async (_, answer) => {
  const failure = new DiscordWorkspaceAuthorizer(config, discord(answer)).exchange("fake-code");

  await expect(failure).rejects.toThrow();
  await expect(failure).rejects.not.toBeInstanceOf(MessagingInstallRefusedError);
  // Nothing of the answer, which holds tokens, reaches the error.
  await expect(failure).rejects.not.toThrow(/fake-access-token/);
});

it.each([
  ["a name that is blank", { id: GUILD, name: "  " }, "Discord server"],
  ["no name", { id: GUILD }, "Discord server"],
  ["a name longer than a label", { id: GUILD, name: "n".repeat(500) }, "n".repeat(200)],
])("names a server with %s", async (_, guild, workspaceName) => {
  const authorizer = new DiscordWorkspaceAuthorizer(
    config,
    discord(() => added(guild)),
  );

  expect((await authorizer.exchange("fake-code")).workspaceName).toBe(workspaceName);
});

it("refuses an answer larger than a server's own", async () => {
  const answer = () => added({ id: GUILD, name: "x", roles: ["r".repeat(1024 * 1024)] });

  const failure = new DiscordWorkspaceAuthorizer(config, discord(answer)).exchange("fake-code");

  await expect(failure).rejects.toThrow(/^Discord sign-in failed$/);
});

it("leaves the server as the bot when its connection is removed", async () => {
  const fetcher = discord(() => new Response(null, { status: 204 }));
  const signal = new AbortController().signal;

  await new DiscordWorkspaceAuthorizer(config, fetcher).disconnect(GUILD, signal);

  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, request] = fetcher.mock.calls[0]!;
  expect(url).toBe(`https://discord.com/api/v10/users/@me/guilds/${GUILD}`);
  expect(request?.method).toBe("DELETE");
  expect(new Headers(request?.headers).get("authorization")).toBe("Bot fake-bot-token");
});

it("counts a server the bot is no longer in as left", async () => {
  const fetcher = discord(() =>
    Response.json({ message: "Unknown Guild", code: 10004 }, { status: 404 }),
  );
  const authorizer = new DiscordWorkspaceAuthorizer(config, fetcher);

  await expect(authorizer.disconnect(GUILD, new AbortController().signal)).resolves.toBeUndefined();
});

it("reports a server it could not leave, with the status that says whether to try again", async () => {
  const fetcher = discord(() => new Response("<html>Unavailable</html>", { status: 503 }));
  const authorizer = new DiscordWorkspaceAuthorizer(config, fetcher);

  const failure = authorizer.disconnect(GUILD, new AbortController().signal);

  await expect(failure).rejects.toBeInstanceOf(DiscordApiError);
  await expect(failure).rejects.toMatchObject({ status: 503 });
});

it("stops leaving when the removal stops waiting", async () => {
  const fetcher = vi.fn<typeof fetch>(
    (_url, request) =>
      new Promise((_resolve, reject) => {
        request?.signal?.addEventListener("abort", () => reject(request.signal?.reason));
      }),
  );
  const waiting = new AbortController();

  const failure = new DiscordWorkspaceAuthorizer(config, fetcher).disconnect(GUILD, waiting.signal);
  waiting.abort(new Error("stopped waiting"));

  await expect(failure).rejects.toThrow("stopped waiting");
});
