import type { MessagingWorkspaceAuthorizer } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import { readBoundedJsonResponse } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { asRecord } from "../../../messaging/messaging-platform-descriptor.js";
import type { DiscordRequest } from "./discord-api.js";
import { DiscordApiError, discordApi } from "./discord-api.js";
import { isSnowflake } from "./discord-thread-id.js";

const AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const TOKEN_URL = "https://discord.com/api/oauth2/token";
/** `bot` alone: the bot joins the server, and the person's account is asked for nothing. */
const SCOPE = "bot";
/** What the bot does in a server, and no more. */
const PERMISSIONS =
  (1n << 10n) | // View channels, which is also what lets it read them
  (1n << 11n) | // Send messages
  (1n << 15n) | // Attach files
  (1n << 16n) | // Read message history, for the thread a mention is in
  (1n << 38n); // Send messages in threads
/** A server's answer carries its roles and emoji, hundreds of each on a large one. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const UNKNOWN_GUILD = 10004;
const FAILED = "Discord sign-in failed";
const APPLICATION_MAX_BYTES = 64 * 1024;

type TokenResponse = { guild?: { id?: unknown; name?: unknown } | null; error?: unknown };

/**
 * Connects a server to the deployment's one bot: a member with the right to add a bot adds it,
 * and the server it joined is the workspace. The application's own id and client secret are the
 * OAuth client, so its redirect must be registered on the application.
 */
export class DiscordWorkspaceAuthorizer implements MessagingWorkspaceAuthorizer {
  readonly provider = "discord";
  private readonly request: DiscordRequest;

  constructor(
    private readonly config: {
      applicationId: string;
      clientSecret: string;
      botToken: string;
      redirectUri: string;
    },
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.request = discordApi(config.botToken, fetcher);
  }

  authorizeUrl(state: string): string {
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: this.config.applicationId,
      // Asks for a code, so the server is read from Discord's answer to it and not from the
      // redirect, whose `guild_id` anyone can write.
      response_type: "code",
      redirect_uri: this.config.redirectUri,
      scope: SCOPE,
      permissions: PERMISSIONS.toString(),
      state,
    }).toString();
    return url.toString();
  }

  async exchange(code: string) {
    const { applicationId, clientSecret, redirectUri } = this.config;
    const response = await this.fetcher(TOKEN_URL, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${applicationId}:${clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    let result: TokenResponse | null;
    try {
      result = await readBoundedJsonResponse<TokenResponse | null>(response, MAX_RESPONSE_BYTES);
    } catch {
      // Raised without its cause: a parse error can quote the body, which holds tokens.
      throw new Error(FAILED);
    }
    // A code that expired, was already used, or was issued to another application or redirect;
    // adding the bot again gets a fresh one.
    if (response.status === 400 && result?.error === "invalid_grant")
      throw new MessagingInstallRefusedError(FAILED);
    // The answer also holds an access token for the person's account. With no scope beyond
    // `bot` it grants nothing, and it is never read, kept or logged.
    const guild = response.ok ? result?.guild : undefined;
    if (!guild || !isSnowflake(guild.id)) throw new Error(FAILED);
    const name = typeof guild.name === "string" ? guild.name.trim() : "";
    return {
      workspaceId: guild.id,
      workspaceName: name.slice(0, MAX_NAME_LENGTH) || "Discord server",
      // One bot serves every server, so a connection holds no secret of its own. Its row still
      // needs a sealed value, and the server id is the one that reveals nothing.
      credential: guild.id,
    };
  }

  /**
   * The bot leaves the server. It would otherwise go on receiving every message of a server
   * whose rooms nothing answers.
   */
  async disconnect(workspaceId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.request(`/users/@me/guilds/${workspaceId}`, { method: "DELETE", signal });
    } catch (error) {
      // Already out: the bot was removed from the server, or the server is gone.
      if (error instanceof DiscordApiError && error.code === UNKNOWN_GUILD) return;
      throw error;
    }
  }
}

/**
 * A server joins only through the code its connection here exchanges while the application
 * requires the OAuth2 code grant. Without it, anyone with an invite link adds the bot to a server
 * the moment they authorize, whether or not the connection is ever finished.
 */
export async function warnUnlessCodeGrantRequired(request: DiscordRequest): Promise<void> {
  const response = await request("/applications/@me", { method: "GET" });
  const application = asRecord(
    await readBoundedJsonResponse<unknown>(response, APPLICATION_MAX_BYTES),
  );
  if (application?.bot_require_code_grant === false)
    getLogger().warn(
      "Anyone can add the Discord bot to a server without connecting it here. Turn on Requires OAuth2 Code Grant under Bot in the Discord Developer Portal.",
    );
}
