import type { MessagingWorkspaceAuthorizer } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import { readBoundedJsonResponse } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";

const LOGIN_ORIGIN = "https://login.microsoftonline.com";
const ORGANIZATION_URL = "https://graph.microsoft.com/v1.0/organization?$select=displayName";
const SCOPE = "openid profile User.Read";
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_NAME_LENGTH = 200;
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FAILED = "Microsoft Teams sign-in failed";

type TokenResponse = { id_token?: unknown; access_token?: unknown; error?: unknown };

/**
 * Connects an organization to the deployment's one bot registration: a member signs in with
 * Microsoft, and the tenant they signed in to is the workspace. The registration's own app id and
 * client secret are the OAuth client, so its redirect must be registered beside the bot.
 */
export class TeamsWorkspaceAuthorizer implements MessagingWorkspaceAuthorizer {
  readonly provider = "teams";
  readonly homeWorkspaceOnly: boolean;
  private readonly multiTenant: boolean;
  private readonly homeTenant: string;

  constructor(
    private readonly config: {
      appId: string;
      appPassword: string;
      tenantId: string;
      /** `MultiTenant` admits other organizations; anything else only the registration's own. */
      appType?: string | undefined;
      redirectUri: string;
    },
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.multiTenant = config.appType?.toLowerCase() === "multitenant";
    this.homeWorkspaceOnly = !this.multiTenant;
    this.homeTenant = config.tenantId.toLowerCase();
    if (!this.multiTenant && !TENANT_ID.test(this.homeTenant))
      throw new Error("Teams workspace connections need the tenant ID as a GUID");
  }

  private endpoint(name: "authorize" | "token"): string {
    const authority = this.multiTenant ? "organizations" : this.homeTenant;
    return `${LOGIN_ORIGIN}/${authority}/oauth2/v2.0/${name}`;
  }

  authorizeUrl(state: string): string {
    const url = new URL(this.endpoint("authorize"));
    url.search = new URLSearchParams({
      client_id: this.config.appId,
      response_type: "code",
      response_mode: "query",
      redirect_uri: this.config.redirectUri,
      scope: SCOPE,
      prompt: "select_account",
      state,
    }).toString();
    return url.toString();
  }

  async exchange(code: string) {
    const response = await this.fetcher(this.endpoint("token"), {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.config.appId,
        client_secret: this.config.appPassword,
        grant_type: "authorization_code",
        redirect_uri: this.config.redirectUri,
        scope: SCOPE,
        code,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    let result: TokenResponse | null;
    try {
      result = await readBoundedJsonResponse<TokenResponse | null>(response, MAX_RESPONSE_BYTES);
    } catch {
      // Raised without its cause: a parse error can quote the body, which may hold tokens.
      throw new Error(FAILED);
    }
    // A code that expired or was already used; signing in again gets a fresh one.
    if (response.status === 400 && result?.error === "invalid_grant")
      throw new MessagingInstallRefusedError(FAILED);
    if (!response.ok || typeof result?.id_token !== "string") throw new Error(FAILED);
    const claims = this.verifiedClaims(result.id_token);
    const name =
      typeof result.access_token === "string"
        ? await bestEffort(
            "read the organization's name for a Teams connection",
            this.organizationName(result.access_token),
          )
        : undefined;
    return {
      workspaceId: claims.tenantId,
      workspaceName: name ?? claims.domain ?? "Microsoft Teams",
      // The registration serves every organization, so a connection holds no secret of its own.
      // Its row still needs a sealed value, and the tenant id is the one that reveals nothing.
      credential: claims.tenantId,
    };
  }

  /**
   * The ID token's claims, checked but not its signature: it was read from the token endpoint's
   * own answer, over TLS, to a request made with the client secret, so it comes from the issuer
   * directly. OpenID Connect lets that stand in for the signature check. No browser carried it.
   */
  private verifiedClaims(idToken: string): { tenantId: string; domain: string | undefined } {
    const claims = decodeClaims(idToken);
    const tenantId = typeof claims?.tid === "string" ? claims.tid.toLowerCase() : "";
    if (
      !claims ||
      !TENANT_ID.test(tenantId) ||
      typeof claims.aud !== "string" ||
      claims.aud.toLowerCase() !== this.config.appId.toLowerCase() ||
      typeof claims.iss !== "string" ||
      claims.iss.toLowerCase() !== `${LOGIN_ORIGIN}/${tenantId}/v2.0` ||
      typeof claims.exp !== "number" ||
      claims.exp * 1000 <= Date.now() ||
      (!this.multiTenant && tenantId !== this.homeTenant)
    )
      throw new Error(FAILED);
    return { tenantId, domain: accountDomain(claims.preferred_username) };
  }

  /** The organization's display name, read as the person who just signed in. */
  private async organizationName(accessToken: string): Promise<string | undefined> {
    const response = await this.fetcher(ORGANIZATION_URL, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    const body = await readBoundedJsonResponse<{ value?: Array<{ displayName?: unknown }> }>(
      response,
      MAX_RESPONSE_BYTES,
    );
    const name = response.ok ? body?.value?.[0]?.displayName : undefined;
    return typeof name === "string" && name.trim()
      ? name.trim().slice(0, MAX_NAME_LENGTH)
      : undefined;
  }
}

function decodeClaims(idToken: string): Record<string, unknown> | null {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The sign-in name's domain, which names the organization when its display name cannot be read. */
function accountDomain(username: unknown): string | undefined {
  if (typeof username !== "string") return undefined;
  const domain = username.slice(username.lastIndexOf("@") + 1).toLowerCase();
  return domain !== username.toLowerCase() && /^[a-z0-9.-]{3,253}$/.test(domain)
    ? domain
    : undefined;
}
