import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { TeamsWorkspaceAuthorizer } from "./teams-workspace-authorizer.js";

const HOME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const config = {
  appId: "33333333-3333-4333-8333-333333333333",
  appPassword: "fake-client-secret",
  tenantId: HOME,
  appType: "MultiTenant",
  redirectUri: "https://api.example.test/api/v1/messaging/install/teams/callback",
};

function idToken(claims: Record<string, unknown> = {}, tenant = OTHER) {
  const payload = {
    aud: config.appId,
    tid: tenant,
    iss: `https://login.microsoftonline.com/${tenant}/v2.0`,
    exp: Math.floor(Date.now() / 1000) + 3600,
    preferred_username: "ada@fabrikam.example",
    ...claims,
  };
  return ["header", Buffer.from(JSON.stringify(payload)).toString("base64url"), "signature"].join(
    ".",
  );
}

/** Microsoft's two answers: the token endpoint's, then the organization's name. */
function microsoft(
  token: () => Response | Promise<Response>,
  organization: () => Response | Promise<Response> = () =>
    Response.json({ value: [{ displayName: " Fabrikam " }] }),
) {
  return vi.fn<typeof fetch>(async (url) =>
    String(url).startsWith("https://graph.microsoft.com/") ? organization() : token(),
  );
}
const signedIn = (claims?: Record<string, unknown>, tenant?: string) => () =>
  Response.json({ id_token: idToken(claims, tenant), access_token: "fake-access-token" });

it.each([
  ["MultiTenant", "organizations"],
  ["multitenant", "organizations"],
  ["SingleTenant", HOME],
  [undefined, HOME],
])("asks Microsoft to sign in at the authority for app type %s", (appType, authority) => {
  const url = new URL(new TeamsWorkspaceAuthorizer({ ...config, appType }).authorizeUrl("nonce"));
  expect(`${url.origin}${url.pathname}`).toBe(
    `https://login.microsoftonline.com/${authority}/oauth2/v2.0/authorize`,
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: config.appId,
    response_type: "code",
    response_mode: "query",
    redirect_uri: config.redirectUri,
    scope: "openid profile User.Read",
    prompt: "select_account",
    state: "nonce",
  });
});

it("declares that sign-in only returns its own organization unless other organizations are admitted", () => {
  const only = (appType?: string) =>
    new TeamsWorkspaceAuthorizer({ ...config, appType }).homeWorkspaceOnly;
  expect([only(), only("MultiTenant")]).toEqual([true, false]);
});

it("refuses to start in single-tenant mode without a tenant GUID", () => {
  expect(
    () => new TeamsWorkspaceAuthorizer({ ...config, appType: undefined, tenantId: "contoso" }),
  ).toThrow("tenant ID");
});

it("exchanges the code for the organization the person signed in to", async () => {
  const fetcher = microsoft(signedIn({}, OTHER.toUpperCase()));
  const connected = await new TeamsWorkspaceAuthorizer(config, fetcher).exchange("fake-code");
  // The tenant id is the workspace and the only thing sealed: no token is kept.
  expect(connected).toEqual({ workspaceId: OTHER, workspaceName: "Fabrikam", credential: OTHER });
  const [url, request] = fetcher.mock.calls[0]!;
  expect(url).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/token");
  expect(request?.method).toBe("POST");
  expect(Object.fromEntries(request?.body as URLSearchParams)).toEqual({
    client_id: config.appId,
    client_secret: config.appPassword,
    grant_type: "authorization_code",
    redirect_uri: config.redirectUri,
    scope: "openid profile User.Read",
    code: "fake-code",
  });
  expect(fetcher.mock.calls[1]![1]?.headers).toEqual({ authorization: "Bearer fake-access-token" });
});

it("accepts only the registration's own tenant in single-tenant mode", async () => {
  const single = { ...config, appType: "SingleTenant" };
  const own = new TeamsWorkspaceAuthorizer(single, microsoft(signedIn({}, HOME)));
  expect((await own.exchange("fake-code")).workspaceId).toBe(HOME);
  const fetcher = microsoft(signedIn({}, OTHER));
  const other = new TeamsWorkspaceAuthorizer(single, fetcher).exchange("fake-code");
  await expect(other).rejects.toThrow(/^Microsoft Teams sign-in failed$/);
  expect(fetcher.mock.calls[0]![0]).toBe(
    `https://login.microsoftonline.com/${HOME}/oauth2/v2.0/token`,
  );
});

it("refuses a code Microsoft no longer accepts as one to start over", async () => {
  const fetcher = microsoft(() =>
    Response.json(
      { error: "invalid_grant", error_description: "AADSTS70008: fake-private-detail" },
      { status: 400 },
    ),
  );
  const failure = new TeamsWorkspaceAuthorizer(config, fetcher).exchange("fake-code");
  await expect(failure).rejects.toBeInstanceOf(MessagingInstallRefusedError);
  await expect(failure).rejects.toThrow(/^Microsoft Teams sign-in failed$/);
});

it.each([
  ["another app's audience", { aud: "44444444-4444-4444-8444-444444444444" }],
  [
    "a tenant that is not a GUID",
    { tid: "common", iss: "https://login.microsoftonline.com/common/v2.0" },
  ],
  ["another tenant's issuer", { iss: `https://login.microsoftonline.com/${HOME}/v2.0` }],
  ["an issuer elsewhere", { iss: `https://login.example.test/${OTHER}/v2.0` }],
  ["an expired token", { exp: Math.floor(Date.now() / 1000) - 1 }],
  ["no expiry", { exp: undefined }],
])("rejects an ID token with %s", async (_, claims) => {
  const fetcher = microsoft(signedIn(claims));
  const failure = new TeamsWorkspaceAuthorizer(config, fetcher).exchange("fake-code");
  await expect(failure).rejects.toThrow(/^Microsoft Teams sign-in failed$/);
  await expect(failure).rejects.not.toBeInstanceOf(MessagingInstallRefusedError);
  // Nothing is asked in the name of a token that was not accepted.
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "a refusal it does not recognise",
    () => Response.json({ error: "invalid_client" }, { status: 401 }),
  ],
  [
    "a server error carrying a refusal",
    () => Response.json({ error: "invalid_grant" }, { status: 503 }),
  ],
  ["an answer with no ID token", () => Response.json({ access_token: "fake-access-token" })],
  ["an ID token that is not one", () => Response.json({ id_token: "fake.token" })],
  [
    "a network failure",
    (): Response => {
      throw new TypeError("fetch failed");
    },
  ],
])("keeps %s a fault", async (_, answer) => {
  const failure = new TeamsWorkspaceAuthorizer(config, microsoft(answer)).exchange("fake-code");
  await expect(failure).rejects.toThrow();
  await expect(failure).rejects.not.toBeInstanceOf(MessagingInstallRefusedError);
});

it("keeps tokens, the code and the client secret out of its errors", async () => {
  const leaky = `{"id_token":"${idToken()}","access_token":"fake-access-token","client_secret":"${config.appPassword}" fake-code`;
  const failure = await new TeamsWorkspaceAuthorizer(
    config,
    microsoft(() => new Response(leaky)),
  )
    .exchange("fake-code")
    .catch((error: Error) => error);
  expect(failure).toBeInstanceOf(Error);
  const shown = `${(failure as Error).message} ${String((failure as Error).cause ?? "")} ${(failure as Error).stack}`;
  for (const secret of [
    "fake-access-token",
    config.appPassword,
    "fake-code",
    idToken().slice(0, 40),
  ])
    expect(shown).not.toContain(secret);
});

it("refuses an oversized token response without reading it", async () => {
  const response = Response.json(
    { id_token: idToken() },
    { headers: { "content-length": String(1024 * 1024 * 1024) } },
  );
  const cancel = vi.spyOn(response.body!, "cancel");
  await expect(
    new TeamsWorkspaceAuthorizer(
      config,
      microsoft(() => response),
    ).exchange("fake-code"),
  ).rejects.toThrow(/^Microsoft Teams sign-in failed$/);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([
  [
    "a refusal",
    () => Response.json({ error: { code: "Authorization_RequestDenied" } }, { status: 403 }),
  ],
  ["an answer that is not JSON", () => new Response("<html>")],
  ["a blank name", () => Response.json({ value: [{ displayName: " " }] })],
  [
    "a network failure",
    (): Response => {
      throw new TypeError("fetch failed");
    },
  ],
])(
  "names the organization after its sign-in domain when Microsoft Graph gives %s",
  async (_, answer) => {
    const authorizer = new TeamsWorkspaceAuthorizer(config, microsoft(signedIn(), answer));
    expect(await authorizer.exchange("fake-code")).toEqual({
      workspaceId: OTHER,
      workspaceName: "fabrikam.example",
      credential: OTHER,
    });
  },
);

it("falls back to the app's name when the token names no account either", async () => {
  const authorizer = new TeamsWorkspaceAuthorizer(
    config,
    microsoft(
      signedIn({ preferred_username: undefined }),
      () => new Response(null, { status: 500 }),
    ),
  );
  expect((await authorizer.exchange("fake-code")).workspaceName).toBe("Microsoft Teams");
});
