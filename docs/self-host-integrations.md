# Tools and integrations

Configure the services bots reach beyond the model: web search, memory, MCP servers, apps,
messaging, cloud coding agents and payments.

## Web search and page reading

Builtin `web_search` and `web_fetch` use keyless HTTP search (DuckDuckGo HTML) and local
Readability extraction by default. To choose [Parallel Search MCP](https://docs.parallel.ai/integrations/mcp/search-mcp),
set `WEB_PROVIDER=parallel` in `.env` and restart both the API and worker. The same bot tools
then return search excerpts and extracted page markdown through HTTPS MCP at
`https://search.parallel.ai/mcp`. Search uses Fast mode without an account or API key.

This option sends search queries and requested page URLs to Parallel, which retrieves pages
on its servers. Conversation accounting uses an HMAC of internal IDs keyed by
`ENCRYPTION_KEY` (shared by the API and worker), so deployments with distinct secrets send
distinct session IDs. Rotating that secret resets the session IDs; the existing development-only
encryption-key fallback also applies here. Anonymous access has service limits; set `PARALLEL_API_KEY` on the API and worker to send a Bearer token and lift those limits. Rate-limit and provider errors are returned
to the bot without switching providers. Per-bot disabled web tools remain disabled. Set
`WEB_PROVIDER=keyless-http` (or remove the setting) to return to the default.

To choose [Keenable](https://docs.keenable.ai) instead, set `WEB_PROVIDER=keenable` and restart
both the API and worker. The same bot tools then return search snippets and extracted page
markdown through HTTPS MCP at `https://api.keenable.ai/mcp`, without an account or API key. This
option sends search queries and requested page URLs to Keenable, which retrieves pages on its
servers. Anonymous access is rate limited per IP address; set `KEENABLE_API_KEY` on the API and
worker to send a key and lift those limits. Errors, per-bot disabled tools and the way back to
the default work as described for Parallel.

## Self-hosted memory

Supermemory, Honcho and Hindsight can run on your own network. In **Settings → Memory**, open **Advanced**, choose **Self-hosted**
and enter the instance's base URL. The operator must set `MCP_ALLOW_PRIVATE_ENDPOINT=true`; workspace owners can then save a local endpoint. It must
be loopback or resolve to private addresses (a Compose service name, an RFC1918 or unique-local
address, or a `.internal` name such as Railway's private network); Rakazo pins the resolved
address for every request. Space members use the saved connection without seeing its key.

A self-hosted Supermemory server must be v0.0.9 or later; run `supermemory-server upgrade` on
older servers.

For [Honcho](https://github.com/plastic-labs/honcho), enable `AUTH_USE_AUTH` on the Honcho
server and use an admin JWT from its `scripts/generate_jwt.py --admin` as the key, so each Space
gets its own workspace. A workspace-scoped JWT works when you enter that workspace. Honcho needs
its own PostgreSQL with pgvector, an LLM provider, and an embedding provider; set
`EMBEDDING_VECTOR_DIMENSIONS` before its first start. Rakazo stores only explicitly saved facts
in Honcho; conversation summaries stay in Rakazo. Bots can forget a saved fact on Honcho v3.2 or
later.

For [Hindsight](https://github.com/vectorize-io/hindsight) 1.0 or later, the key is optional when
the server has no authentication. Hindsight needs its own LLM provider to extract facts. Rakazo
creates a bank per bot and, for the Shared scope, one per Space. Bank names use the reserved
`rakazo-` prefix and fixed-length hashes of the identifiers so legacy identifiers cannot collide.
It does not configure banks, so set extraction missions in Hindsight if you want them. Rakazo sends each finished turn (unless **Learn from conversations** is off) and the
facts bots save; banks under **Recall from banks** are only read. A bank under **Recall from banks**
must be on the same Hindsight server or Cloud account; an app that runs Hindsight embedded on its
own machine keeps its banks there. All names starting with `rakazo-` are reserved and cannot be
listed there, including banks created by another app using that prefix.

## MCP servers

Remote MCP servers and installed API / GraphQL connectors default to public HTTPS. The deployment
owner can attach one on localhost, the same LAN, or a Docker network. Set
`MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and worker to allow these for every user. It also
lets bots send [saved credentials](./bot-secrets.md) to HTTPS origins on private addresses. Cloud
metadata addresses stay blocked. Leave the flag unset on public installs.

Remote MCP servers that use OAuth normally register Rakazo with their provider on the first
**Connect OAuth**. Some providers only accept a client you create in their console. For those,
enter the client ID (and secret, for a confidential client) under **Advanced** when adding the
server, and add the **Redirect URI** shown there (`<your web origin>/mcp/oauth/callback`) to the
client's allowed redirect URIs. The client is stored encrypted with the server's other
credentials and survives **Disconnect**; switching to a different client drops the current grant.
On first use the client is bound to the authorization server the MCP server pointed to, and Rakazo
refuses to send it anywhere else afterwards. Replacing the client clears the binding.

Other providers register clients themselves but only for redirect addresses they know, plus the
loopback addresses desktop apps use, and refuse `<your web origin>/mcp/oauth/callback` with
`invalid_redirect_uri`. Connect those from the desktop app: it signs in on a loopback address
instead and reads the result from its own sign-in window. A browser and the mobile app cannot,
and show the provider's refusal.

Stdio MCP servers can use OAuth too. They do not authorize themselves (the MCP spec has them
read credentials from the environment), so Rakazo runs the flow for them. They are off unless
the API and worker have `MCP_STDIO_ENABLED=true` and the command is listed in
`MCP_STDIO_ALLOWED_COMMANDS`. A stdio server runs inside the API and worker with their access,
so only admins (verified accounts listed in `RAKAZO_ADMIN_EMAILS`) can add or edit one, in
**Settings** or through an agent import; with no admins listed, nobody can. Bots never add stdio servers. Everyone can still add remote servers, and a
stdio server an admin added keeps working for everyone it is available to. When adding the
server, enter the OAuth client, its
**Authorization server** (the issuer, for example `https://accounts.google.com`) and the
**Scopes**, then click **Connect OAuth** as for a remote server. Some providers issue a refresh
token only when asked through extra parameters: for Google, set **Authorization parameters** to
`access_type=offline&prompt=consent`. Pass the grant to the process
through its environment variables:

- A value can reference `{{oauth.access_token}}`, `{{oauth.refresh_token}}`,
  `{{oauth.client_id}}`, `{{oauth.client_secret}}`, `{{oauth.expires_at}}` (epoch milliseconds),
  `{{oauth.scope}}` or `{{oauth.token_type}}`, alone or inside other text.
- A variable can be a **File** instead: its template (often JSON, with the same references) is
  written to a private temporary directory when the process starts, and the variable receives
  the file's path. Use this for packages that read a credentials or token file path.

Rakazo refreshes the grant and restarts the process shortly before an access token it passed
expires, so a long-running process never keeps a dead token. A process that only receives the
refresh token refreshes on its own. Temporary files are removed when the process stops.

A server launched as `npx [-y] <package>[@version]` (or `npx -p <package> <bin>`) is not
downloaded on every start. Rakazo installs the package once, without running its install
scripts, with `npm install` into
`MCP_PACKAGES_DIR` (default `DATA_DIR/mcp-packages`, shared by the API and worker), then runs
its bin directly; `npx` must still be in `MCP_STDIO_ALLOWED_COMMANDS`. The install has its own
timeout, `MCP_STDIO_INSTALL_TIMEOUT_MS` (default 180000), separate from the handshake timeout
`MCP_STDIO_STARTUP_TIMEOUT_MS` (default 30000). Pin a version so every start runs the same
code; npm settings such as `NPM_CONFIG_REGISTRY` can be set in the server's environment
variables. Any other `npx` form (local paths, git and tarball URLs, unknown `npx` flags) is
refused. `npx` is the only supported package launcher: other package managers and runners
(`npm`, `pnpm`, `yarn`, `bun`, `bunx`, `deno`, `uv`, `uvx`, `pipx` and the like) are refused
even when allowlisted. To run a server from another ecosystem, install it on the host and
allowlist its binary. To run a server that lives on another machine, allowlist `ssh`, which the
app image includes, and launch the server through it. An allowlisted interpreter or shell
(`node`, `python`, `sh`) runs any code passed in its arguments, and `ssh` runs local commands
through options such as `ProxyCommand`, so allowlist these only where that is acceptable. Each server runs as one process per user in each of the API and worker,
shared by that user's bots, and stops after `MCP_STDIO_IDLE_MS` (default 900000, 15 minutes)
without use. When a server fails to start, the reason (including the end of its stderr, with
credentials redacted) appears on the server in **Settings**, and its bots are told it is
unavailable instead of silently losing its tools.

Tool discovery keeps at most `MCP_MAX_TOOLS` tools (default 250) and reads at most
`MCP_MAX_PAGES` pages (default 20) per server, for both remote and stdio MCP servers.
Set positive safe integers in `.env`, for example `MCP_MAX_TOOLS=1000` and
`MCP_MAX_PAGES=100`, to change them. Unset, blank or invalid values fall back to the
respective default. Discovery stops when either bound is reached or the server has no
next page, and remains subject to the existing response-size and timeout limits.
Docker deployments need both settings on the API and worker; recreate those containers
after changing them.

A run never waits long on one server. It gives each server `MCP_DISCOVERY_TIMEOUT_MS` (default
20000) to list its tools, then goes on without it; a package still installing finishes in the
background and its tools appear on a later turn. After a failure, runs skip that server for 30
seconds, doubling up to 5 minutes while it keeps failing. A successful **Test connection** or
discovery, or a change to the server's settings, ends the wait at once.

If a server shows its tools in **Settings** but a bot never uses them, run the
[diagnostics report](./self-host.md#reporting-a-problem). Its **Assignment** column names any
space or owner mismatch that keeps the server's tools from that bot.

## Apps and connectors

To offer a larger managed app catalog in Integrations, set a [Composio](https://composio.dev)
Platform project key as `COMPOSIO_API_KEY` on the API and worker. Pipedream is another managed
connector provider. Set `PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID`
and `PIPEDREAM_ENVIRONMENT` (`development` or `production`) on both services. DigitalOcean Action
Gateway is a third: set `DIGITALOCEAN_ACTION_GATEWAY_TOKEN` to a DigitalOcean API token with the
Action Gateway scopes on both services. Apps that need your own OAuth app appear once you register
one for them in Action Gateway. Recreate the services with the updated environment. People authorize their individual apps from Integrations.

People can also bring a personal tool gateway as an MCP connection. The built-in **Executor**
option uses browser sign-in and exposes the apps the person has configured in their Executor
organization. [Composio Connect](https://docs.composio.dev/docs/composio-connect) offers a separate
personal MCP connection at `https://connect.composio.dev/mcp`. It supports browser sign-in for
compatible MCP clients and a consumer key for header-based clients.

Browsing and importing plugins reads public repositories through the GitHub API, which gives
anonymous callers a small hourly quota per address. If plugin previews start to fail, set
`PLUGIN_GITHUB_TOKEN` on the API. The token is sent only to `api.github.com`.
Anyone who can browse or import plugins triggers requests using this token, so use only
a classic token with no scopes to avoid granting private repo or other access.

A call on a shared mailbox is refused when the Outlook sign-in does not request the matching
`.Shared` permission, and a connection made through Composio's default Outlook setup has been seen
to lack it. To let a bot read or send from one, create an Outlook auth config in the Composio
dashboard that lists the defaults plus the `.Shared` variants you need (`Mail.Read.Shared`,
`Mail.ReadWrite.Shared`, `Mail.Send.Shared`), and make it the config new Outlook connections use. The
person's account also needs Full Access to the mailbox in Exchange, and a tenant admin may need to
consent to the `.Shared` permissions. A new config affects new connections only, so people connected
before the change must disconnect and reconnect Outlook.

`INTEGRATIONS_CATALOG_URL` points API connector search at an
[integrations.sh](https://integrations.sh/)-compatible catalog, such as a mirror you host. Give the
base URL. Rakazo appends `api/search`. With the setting unset, **Search public MCP directory** can still
search the public directory on demand. Each service handles its own authorization.

## Messaging apps

Messaging adapters are optional. Configure credentials for the platforms you need; users link
their own bots from **Settings → Messaging**. See [Chat apps](./messaging-apps.md) for the supported
direct-message and group flows. WhatsApp, Feishu/Lark, and Photon are direct-message only.
Slack workspaces, connected Teams organizations and connected Discord servers bring their channels
in as team conversations; Telegram and iMessage through Sendblue use personal group linking.

Each platform turns on when its full set of credentials is present on the API and worker.
Webhooks arrive at `/api/v1/messaging/webhook/<provider>`.

| Platform                    | Settings                                                                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iMessage and SMS (Sendblue) | `SENDBLUE_API_KEY_ID`, `SENDBLUE_API_SECRET`, `SENDBLUE_SIGNING_SECRET`, `SENDBLUE_PHONE_NUMBER`                                                                                                   |
| WhatsApp Business Cloud     | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`; optional `WHATSAPP_API_URL`, `WHATSAPP_BOT_USERNAME`                                          |
| Telegram                    | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET_TOKEN`; `TELEGRAM_GROUPS=off` for direct chats only                                                                                                 |
| iMessage (Photon)           | `PHOTON_PROJECT_ID`, `PHOTON_PROJECT_SECRET`; `PHOTON_WEBHOOK_SECRET` to receive by webhook instead of the stream; more projects as `PHOTON_PROJECT_ID_<NAME>` plus `PHOTON_PROJECT_SECRET_<NAME>` |
| Feishu/Lark                 | `LARK_APP_ID`, `LARK_APP_SECRET`, `LARK_VERIFICATION_TOKEN`; `LARK_ENCRYPT_KEY` when event encryption is on; `LARK_DOMAIN` (`feishu`, the default, or `lark`)                                      |
| Microsoft Teams             | `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_APP_TENANT_ID`; optional `TEAMS_APP_TYPE`, `TEAMS_WORKSPACE_INSTALL` (see below)                                                                      |
| Slack                       | See below                                                                                                                                                                                          |
| Discord                     | `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`; optional `DISCORD_CLIENT_SECRET`. No webhook (see below)                                                                                            |

### WhatsApp Business Cloud

Use an operator-owned business number and the direct adapter. See the
[WhatsApp launch runbook](./hosted-whatsapp-launch.md) for registration, token permissions,
webhook setup, current regional AI restrictions and service-window limits. Credentials alone do
not establish eligibility. Proactive template reminders are not implemented.

### Telegram

Telegram sends its webhook secret in `X-Telegram-Bot-Api-Secret-Token`. The receiving API
uses automatic transport selection and can poll when no webhook is registered; workers never
poll. Register the hosted webhook before starting multiple API instances. Linking destinations
come from the authenticated bot identity, never a configured username.
See the [hosted Telegram runbook](./hosted-telegram.md) for operator registration and acceptance.
An extra bot named `<NAME>` (letters and digits) uses the provider
`telegram-<name>` and the webhook `/api/v1/messaging/webhook/telegram-<name>`; see
[settings with names you choose](./self-host-configuration.md#settings-with-names-you-choose).
Telegram groups use personal group linking, like iMessage: each linked member approves their own
bot, and the per-room listening settings belong to Slack, Teams and Discord team conversations only. In
BotFather run `/setprivacy` on the bot and choose **Disable** (or make it a group admin), or the
bot only receives group messages that mention it. Broadcast channel posts never start runs.
Multiple bots can run side by side, allowing one person to link a different Rakazo bot through
each.

### iMessage through Photon

This connection uses the Stable Spectrum API, not Photon 2.0 Beta credentials. See the
[hosted iMessage/SMS runbook](./hosted-imessage-sms.md) for adapter limits and operator checks.

Photon receives messages over an outbound stream from the API, so it works without a public URL.
To use webhooks instead, set `PHOTON_WEBHOOK_SECRET`. Each additional project uses
`PHOTON_PROJECT_ID_<NAME>` and `PHOTON_PROJECT_SECRET_<NAME>` (plus
`PHOTON_WEBHOOK_SECRET_<NAME>` for webhooks), and appears as `photon-<name>`. On shared lines,
the person must text first. Group chats are not supported.

### Feishu/Lark

Create a custom app with the Bot capability and subscribe to `im.message.receive_v1`. Point the
event subscription at `/api/v1/messaging/webhook/lark`. Use webhook/HTTP delivery, not long
connection. Set `LARK_DOMAIN=lark` for Lark or leave the default `feishu` for Feishu. Set
`LARK_ENCRYPT_KEY` when event encryption is enabled. The adapter and SDK load only when configured.

### Linking and signup

People link a chat app to their account from **Messaging** settings. `MESSAGING_OPEN_SIGNUP=true`
instead gives unknown senders their own chat-only accounts, whose runs use the deployment model.

In rooms, a bot decides whether to answer ambient messages with its own model. To use a separate
model for that decision, set both `TEAM_CHAT_JUDGE_PROVIDER` and `TEAM_CHAT_JUDGE_MODEL`.

### Microsoft Teams

One bot registration serves the whole deployment, not one Rakazo account, space, or bot. Each
person links their own Teams personal chat to one of their bots with a code,
and replies use that linked conversation, including after a server restart. Channels and group
chats are team conversations, as in a Slack workspace: a server admin who owns a Space connects a
Microsoft 365 organization from Messaging settings by signing in with Microsoft, and that
organization's channels and group chats answer as their bot. Teams rooms are never linked person
by person.

Set these on the API and worker:

| Setting                   | Value                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `TEAMS_APP_ID`            | The app registration's **Application (client) ID**                                          |
| `TEAMS_APP_PASSWORD`      | The client secret's **Value**                                                               |
| `TEAMS_APP_TENANT_ID`     | The **Directory (tenant) ID** that owns the registration, for either app type               |
| `TEAMS_APP_TYPE`          | `SingleTenant` (the default) or `MultiTenant`, in any case; another value stops startup     |
| `TEAMS_WORKSPACE_INSTALL` | `true` lets people connect organizations; startup then fails without `API_URL` or the above |

#### Register the bot

1. In the Microsoft Entra admin center, register an app for **Single tenant only** and create a
   client secret. Create an Azure Bot that uses this registration as its **Single Tenant**
   identity, then enable the bot's Microsoft Teams channel. Give nobody the keys of its other
   channels, such as Web Chat or Direct Line: Rakazo reads every activity the bot receives as a
   Teams message, and those channels let the sender choose who a message is from.
2. Set `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, and `TEAMS_APP_TENANT_ID` on the API and worker.
3. Set the bot's messaging endpoint to
   `https://your-domain.example/api/v1/messaging/webhook/teams`. It must be publicly reachable over
   HTTPS. Microsoft JWT verification remains enabled.
4. Build the [app package](#teams-app-package) and check it in Developer Portal for Teams under
   **Publish → App validation**.
5. Have a Microsoft 365 administrator upload the package to the organization's Teams app catalog
   and allow the app for its intended users. Install that catalog app in Teams and open its
   personal chat.
6. In Rakazo, choose **Connect** next to Microsoft Teams under **Settings → Messaging**, pick a
   bot, and send the code in a direct message to the Teams app within 10 minutes.

Until organizations can connect, the bot answers personal chats only, and its own organization's
rooms only through `TEAM_CHAT_BOT_ID` (below).

#### Connect organizations

The sign-in reuses the bot's app registration and client secret; no second app or secret is
needed.

1. In the app registration, open **Authentication**, select **Add Redirect URI**, choose **Web**,
   and enter `https://your-domain.example/api/v1/messaging/install/teams/callback` using your
   public API origin (`API_URL`). See Microsoft's
   [redirect URI guide](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri).
2. Under **API permissions**, make sure the Microsoft Graph delegated permissions `openid`,
   `profile`, and `User.Read` are listed. A new registration already has `User.Read`.
3. Set `TEAMS_WORKSPACE_INSTALL=true` and `API_URL` on the API and worker, then restart both. In
   single-tenant mode `TEAMS_APP_TENANT_ID` must be the tenant's GUID, not a domain name.

Someone then connects from **Settings → Messaging** by choosing
**Add Microsoft Teams organization** and signing in with a Microsoft work or school account. Only
a server admin, a verified account listed in `RAKAZO_ADMIN_EMAILS`, who is also an owner of the
Space they have open sees that button, for every organization and either app type: Microsoft's
sign-in shows that someone belongs to an organization, not that they administer it. With no server
admin listed, nobody can connect, and the API logs a warning at startup. Everyone else links their
personal chat with a code; that button reads **Link DMs** where Teams has other rows and
**Connect** where it has none.

The organization answers as the first bot of whoever connected it, in the space they have open.
The first one holds it. Another server admin who connects it takes it over: the earlier holder's
connection then ends, and the organization's channels and group chats start again under the new
holder's bot. A holder who leaves the space loses the connection. While its bot is archived, the
organization's rooms get no answer; the holder can still move it to another bot or disconnect it.

Moving the connection to another bot and turning on **Answer unlinked DMs** take what connecting
takes: a server admin who owns the space. A holder who could not connect the organization today
keeps the connection as it is and can still turn unlinked DMs off or disconnect it: one who is no
longer a server admin, or a space owner who connected another organization with a multi-tenant
registration before that took a server admin.

The menu on the organization's row holds the rest, for its holder:

- **Change bot** moves the connection to another of the holder's bots in the same space. Its
  channels and group chats start again with that bot; the earlier conversations stay with the old
  bot as history. When the holder signs in to the organization again, the connection keeps that
  bot.
- **Answer unlinked DMs** has the organization's bot answer the personal chats of people in the
  organization who linked no bot of their own. It is off until the holder turns it on. Someone who
  links their own bot is answered by it from then on. Those chats belong to the organization's
  bot, so everyone in its space can read them, and their runs use the bot owner's account. Each
  person has one run at a time: what they send while it works waits, and the next run answers it
  all together.
- **Disconnect** ends the connection. The organization's channels and group chats are then no
  longer answered, not even by a reply that was still being written; personal chats that members
  linked keep working.

The sign-in finishes in the web app, in the browser that started it and as the person who
started it. Mobile opens it in the system browser, where that person may first have to sign in
to Rakazo.

The connection is named after the organization's display name, read from Microsoft Graph with the
sign-in's `User.Read` access. When that read fails, it is named after the signed-in account's
domain, or "Microsoft Teams".

A channel or group chat message from an organization nobody connected is dropped without a reply,
and the API logs `messaging inbound dropped` with the reason `room of no connected workspace`.
When `TEAM_CHAT_BOT_ID` is set, that bot answers the rooms of the registration's own
organization, the one `TEAMS_APP_TENANT_ID` names by its GUID, for as long as nobody has
connected it. It answers no other organization: a multi-tenant registration also receives the
rooms of every organization that installed the app, and those are dropped until someone there
connects. A connected organization's rooms go to its own bot.

#### Single-tenant or multi-tenant

With `TEAMS_APP_TYPE` unset or `SingleTenant`, only the organization that owns the registration
can sign in and connect. Microsoft stopped creating
multi-tenant Azure Bots after July 31, 2025, so a bot created since then is single-tenant, or a
managed identity, which Rakazo does not support
(see [Azure Bot app types](https://learn.microsoft.com/en-us/azure/bot-service/abs-quickstart)).

`MultiTenant` requests the bot's tokens as a multi-tenant bot and accepts a sign-in from any
Microsoft Entra organization; personal Microsoft accounts cannot connect. It needs an Azure Bot
created as multi-tenant before that date, with an app registration whose supported account types
are **Multiple Entra ID tenants**.

The sign-in shows that someone belongs to an organization, not that they administer it, so here
too only a server admin connects one.

Each other organization also has to install the app. Microsoft documents that a custom app's
`webApplicationInfo.id` must be registered in the organization that uploads it
([RSC declarations](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/declare-resource-specific-consent-requirements)),
so another organization may need the package without `webApplicationInfo` and `authorization`, in
which case its rooms deliver mentions only. Depending on its
[user consent settings](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent),
an administrator there may also need to approve the sign-in.

#### Teams app package

The package is a zip with `manifest.json`, `color.png`, and `outline.png` at its root. This
manifest uses [schema](https://learn.microsoft.com/en-us/microsoft-365/extensibility/schema/)
version 1.31. It also passes the 1.25 schema, so you can lower `$schema` and `manifestVersion` if
your tools do not accept 1.31 yet.

```json
{
  "$schema": "https://developer.microsoft.com/json-schemas/teams/v1.31/MicrosoftTeams.schema.json",
  "manifestVersion": "1.31",
  "version": "1.0.0",
  "id": "00000000-0000-0000-0000-000000000001",
  "developer": {
    "name": "Example Org",
    "websiteUrl": "https://your-domain.example",
    "privacyUrl": "https://your-domain.example/privacy",
    "termsOfUseUrl": "https://your-domain.example/terms"
  },
  "name": {
    "short": "Rakazo",
    "full": "Rakazo"
  },
  "description": {
    "short": "Talk to your Rakazo bots in Teams.",
    "full": "Message your own Rakazo bot in a personal chat, or mention a connected organization's bot in a channel or group chat. In a conversation set to listen, the bot reads every message there to decide when to reply."
  },
  "icons": {
    "color": "color.png",
    "outline": "outline.png"
  },
  "accentColor": "#FFFFFF",
  "bots": [
    {
      "botId": "00000000-0000-0000-0000-000000000002",
      "scopes": ["personal", "team", "groupChat"],
      "supportsFiles": true
    }
  ],
  "validDomains": ["your-domain.example"],
  "webApplicationInfo": {
    "id": "00000000-0000-0000-0000-000000000002"
  },
  "authorization": {
    "permissions": {
      "resourceSpecific": [
        { "name": "ChannelMessage.Read.Group", "type": "Application" },
        { "name": "ChatMessage.Read.Chat", "type": "Application" }
      ]
    }
  }
}
```

Replace:

- `id`: a new GUID of your own for the Teams app. Keep it for later versions.
- `botId` and `webApplicationInfo.id`: your `TEAMS_APP_ID`.
- `developer`, `name`, and `description`: your own. The three developer URLs must open your
  website, privacy policy, and terms of use.
- `validDomains`: your public host. The app has no tabs, so Teams loads nothing from it.
- `version`: raise it whenever you upload a changed manifest.
- `color.png`: a 192 by 192 pixel full-color PNG. `outline.png`: a 32 by 32 pixel PNG, white on a
  transparent background.

What the manifest turns on:

- The `team` and `groupChat` scopes let people add the app to a team or a group chat. A package
  made for direct messages has only `personal`; upload this one as a new version. Personal chats
  already linked keep working.
- `ChannelMessage.Read.Group` and `ChatMessage.Read.Chat` deliver channel and group chat messages
  that do not mention the bot, which **Listen** needs, and let it load a channel thread's earlier
  messages. Without them only mentions arrive. A team or chat owner approves them when adding or
  updating the app; see
  [receiving all messages](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/enable-receive-all-chat-messages).
- `supportsFiles` lets people attach files in the personal chat. Rakazo never sends a file
  through Teams' file consent.
- Without `supportedChannelTypes`, the app is offered in standard channels only.

#### Installation and policies

For **Permissions needed** during installation, check the app's availability for the affected
user in Teams admin center. For a Developer Portal preview or personal package upload, also check
**Teams apps → Setup policies → Upload custom apps** in the policy actually assigned to that user.
A separate test-user policy can enable previews without changing the organization-wide default.
Changes can take a few hours. Install the organization catalog version when the administrator has
already published it there; a Developer Portal preview is a separate upload path. After uploading
a new version, update the app in each team and group chat so its owner can approve new
permissions.

See Microsoft's [custom app installation guide](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/deploy-and-publish/apps-upload)
and [app setup policies](https://learn.microsoft.com/en-us/microsoftteams/teams-app-setup-policies).

#### Limits

- Replies are sent as Markdown and split into several messages when long. A part the Teams
  adapter would render larger than 28 KB is sent as the text the bot wrote, still Markdown, and
  the API or worker that sent it logs `sending a Teams reply as literal text`.
- In a channel the bot replies in the thread of the message it answers. Group chats have no reply
  threads, so replies there are new messages in the chat.
- Personal and group chats show a typing indicator; channels show none.
- The bot sends files only in personal chats, and only a still PNG or JPEG up to 1 MB and 1024
  pixels a side, shown inline, matching Microsoft's
  [inline image limits](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/agents-inline-images).
  Any other file is not sent, and the person gets `Could not send "<file name>".` instead.
- Pasted pictures and files attached in a personal chat reach the bot. Rakazo also accepts file
  cards in channel messages, but Microsoft documents attaching files to a bot only in personal
  chats, and this has not been tried.
- When the bot is mentioned in a channel thread it has not seen, it loads the thread's earlier
  messages. That may fail for another organization's teams in multi-tenant mode and for channels
  other than General. The API then logs `team chat thread history was not loaded`, and the mention
  is still answered.
- Microsoft says Teams does not deliver posts from other bots, including Workflows, even with the
  permissions above, so automated-sender rules may have nothing to act on.
- Microsoft's [file guidance](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/bots-filesv4)
  (updated November 20, 2026) says that from March 1, 2027, file download URLs need an access
  token, and a token acquired with a client secret gets HTTP 401; only a certificate, federated
  identity credential, or managed identity will do. It also asks for the `File.ReadSelected.User`
  permission in the manifest from January 15, 2027. Rakazo downloads attached files without a
  token and has no setting for those credentials, so attached files will stop reaching the bot on
  March 1, 2027 until it does. Pasted pictures do not use those URLs.
- The organization sign-in uses Microsoft's global endpoints, so sovereign clouds are not
  supported.
- Starting a new DM by user address is not supported.

None of the following has been tried against a live Microsoft tenant: the organization sign-in,
how Teams renders the Markdown, the message size Teams accepts in practice, use across
organizations, and whether `User.Read` can read the organization's display name.

#### Verify the setup

1. Link a user in the registration's organization and check a message and reply in the personal
   chat. Repeat with a second user linked to a different Rakazo bot to check individual routing.
2. Connect the organization, add the app to a team, and mention it in a channel post. The reply
   should arrive in that post's thread, from the connection's bot.
3. Reply in that thread with another mention; the answer should stay in the thread. With the
   permissions above, set the conversation to **Listen** and reply without a mention.
4. Disconnect the organization. Without `TEAM_CHAT_BOT_ID`, a new mention in the channel should
   get no answer and show as dropped in the API log, while the personal chats still answer. With
   it, the registration's own organization is answered by that bot again.

A validated package or successful installation alone does not verify message delivery.

### Slack

For Slack workspace installations, set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and
`SLACK_SIGNING_SECRET` on the API and worker. Register the OAuth redirect URL
`https://app.example.com/api/v1/messaging/install/slack/callback` using your public
API origin (`API_URL`). Enable distribution in the Slack app's Manage Distribution
settings so other workspaces can install it. Enable Slack Events API delivery to
`https://app.example.com/api/v1/messaging/webhook/slack`, with `app_mention`,
`message.im`, `message.channels`, `message.groups`, `message.mpim`, and
`app_uninstalled`. Enable the app's Messages tab. The install flow requests the
message/history, channel/user lookup, file read and write, and reaction-write scopes it uses;
reinstall the Slack app after changing scopes. Socket Mode is not used.

In Messaging settings, select **Connect** on the Slack row. The workspace answers as
the first bot in your default space, whichever space is open. Each Slack workspace
belongs to one Rakazo space and one installation owner; installing it from another
space is rejected. To DM that bot, use **Link DMs** and send the code in a DM to the
Slack app. Teammates in the same space can link their own bots the same way.
Invite the Slack app to channels and mention it to receive replies there. The
bot's external conversations offer **Mentions only**, **Listen**, and room guidance.
Workspace setup and personal linking are available on web, desktop and mobile.
Mobile opens Slack authorization in the system browser; return to the app when it
finishes. Channel listening settings currently live in the web/desktop interface.

Tokens are encrypted with the configured secret store. Workers resolve the
installation for every outbound operation, including queued replies; disconnecting
an installation stops further delivery and unlinks its personal DMs. Slack's signed
`app_uninstalled` event also removes the installation. Disconnect removes Rakazo's
local credentials; remove the app in Slack to revoke Slack's installation itself.
The installation owner must retain space membership and an active bot. Workspace
installations require a workspace-level bot token without Slack token rotation;
Enterprise Grid org-wide installs and rotating tokens are rejected explicitly.

The older `SLACK_BOT_TOKEN` plus `SLACK_SIGNING_SECRET` configuration still supports
a single workspace. OAuth mode takes precedence when configured; existing static
Slack identities/conversations must be relinked before using workspace installs.
`TEAM_CHAT_BOT_ID` only selects a channel bot for the static configuration. It does
not override workspace installations or personal DMs. Slack tools authorized from
the Integrations screen are a separate connection from this messaging surface.

### Discord

One Discord application and its bot serve the whole deployment. Each person links their own direct
messages with the bot to one of their bots with a code. A server's channels are team
conversations, as in a Slack workspace: an owner of a Space connects the server from Messaging
settings by adding the bot to it, and its channels answer as their bot. Channels are never linked
person by person.

Set these on the API and worker:

| Setting                  | Value                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `DISCORD_APPLICATION_ID` | The **Application ID** on the application's **General Information** page                                     |
| `DISCORD_BOT_TOKEN`      | The token from **Reset Token** on the **Bot** page                                                           |
| `DISCORD_CLIENT_SECRET`  | Optional: lets people [connect servers](#connect-servers); startup then fails without `API_URL` or the above |

The application ID and the token together turn Discord on. Other `DISCORD_*` variables that
Discord libraries read, such as `DISCORD_PUBLIC_KEY` or `DISCORD_MENTION_ROLE_IDS`, have no effect.
The API receives and sends, and the worker sends, so both need the settings; the Compose files pass
all three to both.

Messages arrive only over a connection the API opens to Discord, its Gateway. Nothing is received
over HTTP: there is no webhook or interactions endpoint to register, and receiving needs no public
address. `API_URL` matters only for connecting servers, because Discord sends the browser back to
it.

#### Create the bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications), choose
   **New Application**, name it, and create it. Copy the **Application ID** from
   **General Information** into `DISCORD_APPLICATION_ID`.
2. On the **Bot** page, choose **Reset Token** and copy the token into `DISCORD_BOT_TOKEN`. Discord
   shows it only once, and anyone who has it can act as the bot.
3. On the same page, under **Privileged Gateway Intents**, turn on **Message Content Intent** and
   save. Without it Discord refuses the connection and no message arrives at all, not even a direct
   message; the API logs an error naming the intent and tries again only after 5 to 12.5 minutes,
   each try spending one of the bot's daily connections (see [What runs where](#what-runs-where)).
   The switch is enough while fewer than 10,000 people can see the bot. Past that, or once the
   application is verified, which Discord requires at 100 servers, Discord must also approve the
   intent ([privileged intents](https://docs.discord.com/developers/events/gateway#privileged-intents)).
4. Set both settings on the API and worker, then restart both.

People can now link their direct messages, but Discord delivers a direct message only between the
bot and someone who shares a server with it, and the bot is in none yet. It joins a server when
someone connects one (below). On a deployment without server connections, add it with an invite
link from the portal's **OAuth2 → URL Generator** with the `bot` scope; that server's channels get
no answer.

#### Connect servers

Connecting a server adds the bot to it through Discord's sign-in, with the application's own client
secret; no second application is needed.

1. On the application's **OAuth2** page, under **Redirects**, add exactly
   `<API_URL>/api/v1/messaging/install/discord/callback` with your public API origin, such as
   `https://rakazo.example.com/api/v1/messaging/install/discord/callback`, and save. Copy the
   **Client Secret** into `DISCORD_CLIENT_SECRET`; choose **Reset Secret** if none is shown.
2. On the **Bot** page, turn on **Requires OAuth2 Code Grant**. Rakazo needs it: anyone adding the
   bot then goes through a full sign-in, whose answer names the server, and a plain invite link can
   no longer add the bot to a server nobody connected
   ([advanced bot authorization](https://docs.discord.com/developers/topics/oauth2#advanced-bot-authorization)).
3. On the same page, leave **Public Bot** on so that people other than the application's owner can
   connect their servers. With it off, only the owner can add the bot
   ([bot authorization flow](https://docs.discord.com/developers/topics/oauth2#bot-authorization-flow)).
4. Set `DISCORD_CLIENT_SECRET` and `API_URL` on the API and worker, then restart both.

Someone then connects from **Settings → Messaging** by choosing **Add Discord server**, picking a
server on Discord's page and confirming the bot's permissions. Only an owner of the Space they have
open sees that button, and Discord offers only the servers where they have the proper permissions,
which in practice means **Manage Server**. Beside it, the button that links direct messages reads
**Link DMs**; for everyone else, and on a deployment where servers cannot connect, it reads
**Connect**. The server answers as their first bot in the space they have open, and is named as
Discord names it.

Holding a server works as for a [Teams organization](#connect-organizations): the first one to
connect it holds it, and a server admin who connects it takes it over. Anyone else is told that
someone else already connected it. Discord still decides who may add the bot, so the admin also
needs that right in the server. Connecting it again from the same space renews the holder's own
connection. The holder's menu has **Change bot**, which takes an owner of the space, and
**Disconnect** (below). It has no **Answer unlinked DMs**, because a Discord direct message names
no server. A takeover or a bot change leaves the bot in the server.

Only the person who started a connection can finish it, in the web app, and Rakazo takes the server
from Discord's answer to the sign-in, never from the address the browser comes back with. Mobile
opens the sign-in in the system browser, where that person may first have to sign in to Rakazo.

When it joins, the bot asks for these permissions and no others:

| Permission               | Used to                                                 |
| ------------------------ | ------------------------------------------------------- |
| View Channels            | See channels and read their messages                    |
| Send Messages            | Answer in channels                                      |
| Send Messages in Threads | Answer in threads                                       |
| Attach Files             | Send files                                              |
| Read Message History     | Read the earlier messages of the thread a mention is in |

It asks for no Administrator, no Mention Everyone and no right to create threads. Channel
permission overrides still apply: the bot sees and answers only in channels where it may view and
send messages ([permissions](https://docs.discord.com/developers/topics/permissions#permission-overwrites)).

A channel message from a server nobody connected gets no answer, even with the bot in that server.
`TEAM_CHAT_BOT_ID` answers no Discord channel: Discord channels always need a connection.

#### Disconnect servers

The holder disconnects a server with **Disconnect** in the menu on its row. The bot then leaves the
server and its channels are no longer answered; to use it there again, connect the server again.
Deleting the bot that answers a server, or the space it belongs to, disconnects it the same way.

- When the bot is removed in Discord, by kicking it or deleting the server, Rakazo ends the
  connection, and a Space owner can connect the server again. A removal while no API instance holds
  the connection to Discord, as during a deploy, goes unnoticed: disconnect the server in Rakazo
  then.
- When a connection stops answering without a disconnect, for example because its holder left the
  space, the bot stays in the server and Rakazo answers nothing there. A server admin can take the
  server over; otherwise remove the bot in the server's settings in Discord.

#### What runs where

One API process holds the connection to Discord at a time; with several API instances, the others
stand by. When the holder stops, as in a deploy, another takes over within moments, and when it
crashes, within about a minute. Discord does not hand a new connection the messages sent before it
opened, so a message sent while no instance holds the connection is not delivered: the person sends
it again. Replies go out from the API and the worker.

Discord allows a bot 1,000 new connections a day and resets its token when it goes over
([identifying](https://docs.discord.com/developers/events/gateway#identifying)). Rakazo therefore
waits before opening a lost connection again, 30 seconds at first and doubling up to about 10
minutes, and opens none that would leave less than a tenth of the day's connections.

#### Limits

- Replies longer than 2,000 characters are sent as several messages. A part that would be longer
  once formatted for Discord is sent as the text the bot wrote, which Discord also reads as
  Markdown, and the API or worker that sent it logs `sending a Discord reply as literal text`.
- Tables are sent as a monospace block, an image inside a reply as a link to it, and headings keep
  up to three levels.
- The bot sends files up to 20 MiB each, Discord's default
  ([uploading files](https://docs.discord.com/developers/reference#uploading-files)). A larger file
  is not sent, and the person gets `Could not send "<file name>".` instead.
- Discord shows the bot typing for about 10 seconds, in the channel, not until the reply is sent.
- A reply goes into the channel, or into the thread the message was in. Rakazo opens no threads.
- A reply notifies only the people it mentions, never a role, `@everyone` or `@here`.
- Posts from other bots and from webhooks are automated senders, handled by each conversation's
  **Automated senders** setting.
- Discord refuses a message to someone who blocked the bot or shares no server with it
  ([error codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes#json-json-error-codes)).
  Rakazo gives such a message up instead of retrying it.
- There are no slash commands.

#### Verify the setup

1. As an owner of the Space you have open, connect a server you manage with
   **Add Discord server**. The bot should join the server.
2. In Discord, open a direct message with the bot. In Rakazo, choose **Link DMs** next to Discord
   and send the code there. The bot should confirm the link and then answer a message.
3. Mention the bot in a channel of that server. The answer should arrive in the channel, from the
   connection's bot. Start a thread on a message and mention the bot there; the answer should stay
   in the thread. Set the conversation to **Listen** and write without a mention.
4. Disconnect the server. The bot should leave it.

#### Troubleshooting

- **Nothing arrives, not even direct messages**: the API logs `discord gateway ready` once it holds
  the connection. Until then it logs `messaging inbound connection lost` with
  `connection: "discord"` and an error that says what to fix, such as
  `Discord refused the Message Content intent. Enable it for the application under Bot, Privileged Gateway Intents, in the Discord Developer Portal.`
  or `Discord rejected the bot token. Check DISCORD_BOT_TOKEN.` A token reset, by you or by Discord
  after too many connections, ends the old token. After fixing it, restart the API instead of
  waiting for its next attempt.
- **Direct messages are answered, a channel is not**: when the API logs `messaging inbound dropped`
  with `reason: "room of no connected workspace"`, nobody connected the server or its connection
  stopped answering (see [Disconnect servers](#disconnect-servers)). Otherwise the bot may not view
  or send messages in that channel, or the conversation is set to **Mentions only** and nobody
  mentioned the bot.
- **The bot answers nothing after many restarts**: every start of the API opens a new connection,
  and Discord counts them. When the error in `messaging inbound connection lost` reads
  `Discord allows this bot <N> more Gateway sessions of <T> for now, and <R> are kept in reserve`,
  the day's count is nearly spent. The API opens the connection by itself once Discord resets the
  count, within a day; restarting it again does not help.
- **A direct message gets no answer**: the person has not linked their direct messages, or no
  longer shares a server with the bot.
- **No Add Discord server in Messaging settings**: the person is not an owner of the Space they
  have open, `DISCORD_CLIENT_SECRET` is not set on the API, or the API has not restarted since.
- **Discord shows an error instead of its server picker**: the redirect is not registered exactly
  as above, or **Public Bot** is off and the person is not the application's owner.
- **A refusal after Discord's page**: the page says why: someone else already connected the
  server and the person is not a server admin, the person is no longer an owner of the space, or
  more than 10 minutes passed after choosing **Add Discord server**. **Could not connect** means
  the person cancelled on Discord's page.
- **The API warns that anyone can add the bot to a server**: turn on **Requires OAuth2 Code Grant**
  as in [Connect servers](#connect-servers).
- **One message got no answer during a deploy**: it was sent while no API instance held the
  connection. Send it again.
- **The bot left a server**: someone disconnected it in Rakazo, or deleted the bot that answered
  it. Connect the server again.

## Cloud coding agents

Cloud agents delegate a repository task to a hosted coding agent and track its result in the bot's chat. They are separate from the bot computer and its in-turn subagents. Web, Electron, and mobile show the same status and pull-request link.

The default is `CLOUD_AGENT_PROVIDER=none`. Core workflows do not require Cursor or any other hosted coding provider.

### Enable Cursor

Configure the API and worker with the same values:

```dotenv
CLOUD_AGENT_PROVIDER=cursor
CLOUD_AGENT_SPACE_ID=example-space-id
CURSOR_API_KEY=replace-with-your-key
```

The key and explicit Space ID are both required. Use a credential whose connected repositories may be accessed by members of that Space. Each created agent is additionally bound to its initiating user; another user cannot inspect, reply to, or cancel it by supplying an agent ID. The deployment key is never a model tool argument.

### Connect T3 Code

T3 Code runs agents on a machine you control. Each user connects their own T3 Code environment; it needs no deployment setting, whatever `CLOUD_AGENT_PROVIDER` says, and follows the MCP server's usual access: the Rakazo agents it is assigned to, in the Spaces where it is available. Cloud agents those Rakazo agents launch then run on T3 Code instead of the deployment's provider; ones already running on the deployment's provider stay reachable.

1. In T3 Code, copy the address from **Use T3 Code in another app (MCP)**. It ends in `/mcp`.
2. In Rakazo, add it under **MCP servers** as a remote server and click **Connect OAuth**.
3. On the T3 Code page that opens, set the access level to **Auto** (without a sign-in code it starts at **Read only**) and approve.

Rakazo identifies a compatible connection by its orchestrator tools and input schemas, an explicit operate grant, and matching OAuth resource and authorization origins, rather than a display name.

With **Read only**, the server is not used for new agents. With **Supervised**, every run that edits files waits for approval in T3 Code, and its card shows it running until then. To change the level, disconnect the server and connect it again; disconnecting ends its running agents as expired. T3 Code also refuses follow-ups and cancellation on threads running above the chosen level, such as full-access threads started in its own UI.

T3 Code's approval lasts 30 days and cannot be renewed. Once it lapses or is revoked, new agents stop using the server, the cards of its running agents end as expired, and the server shows **Reconnect OAuth**. Removing, disabling or disconnecting the server, or making it unavailable in the Space, ends its agents the same way. Meanwhile new cloud agents run on the deployment's provider, if there is one.

The address from step 1 goes through T3 Connect and is public HTTPS. A direct private address, such as a Tailscale one, needs `MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and worker. That setting is deployment-wide: it lets every user's MCP servers reach private addresses.

A launch with a repository runs in a new worktree of the unarchived T3 Code project whose Git remote matches it, branched from that project's current checkout; a repository with no matching project is rejected. A launch without one uses a scratch folder. Agents use T3 Code's default model or, with none set, the first model of a provider that can run. Images are not supported. Rakazo sends a follow-up only after the agent's run ends; it waits behind a turn started in T3 Code itself. Cancel stops only the agent's current run, or removes a follow-up that has not started. When another run starts on the thread right after the agent's run finishes, as when T3 Code continues on its own, the card follows that run. A follow-up T3 Code holds instead of starting, as after a stopped or failed worktree setup, a provider failure or **Stop** in T3 Code, ends the card as failed after about a minute and is removed from T3 Code's queue where the connection's access allows it. A T3 Code version without the tools Rakazo uses fails the card.

The tools are `cloud_agent_launch`, `cloud_agent_status`, `cloud_agent_reply`, and `cloud_agent_cancel`. All three mutations participate in the existing action-approval rules and auto-review policy. As with other consequential tools, an empty rule set and disabled auto-review permit execution by default.

Launch accepts a prompt, optional repository, images, and `openPr`. Raw environment variables are intentionally unsupported: passing secrets through model-generated tool arguments would persist them in ordinary history. Configure remote environment secrets directly with the provider.

### Recovery

The database stores ownership and pending operations independently of chat cards. The worker and reconciler recover queue failures and interrupted launches. Cursor creates use a stable client agent ID, so retrying an accepted create does not create another remote agent. T3 Code launches use a stable request key the same way, unless the server is reconnected while one is in flight.

Each follow-up tracks its own remote run. When a follow-up response is lost, the worker observes the latest run instead of resending the prompt. Until it can distinguish the new run, status remains pending; it does not claim the older run completed the follow-up. Cancellation likewise remains pending until the remote state confirms it. If a request's outcome remains unknown indefinitely, inspect the agent on the provider's site.

Clearing a chat, deleting or archiving its bot, or removing the owner's Space membership causes pending remote work to be cancelled on the next reconciliation. Clearing a chat does not erase ownership or recreate the removed card. Terminal notifications are deduplicated in the durable record.

The stored credential binding fails closed if the key or provider changes. Cancel or finish active agents before rotating credentials, changing the authorized Space, or disabling the provider. If changed prematurely, restore the previous configuration to reconcile those agents, or stop them directly with the provider. No existing agent is silently routed through a replacement credential.

### Offline verification

`CLOUD_AGENT_PROVIDER=emulator` runs the real Cursor adapter against an in-process Cursor HTTP emulator for development and web E2E. It is not durable across separate processes.

The emulator models run creation, unknown run statuses, archived or expired agents, removed agents and runs, rejected keys, and rate limits without network calls. The conformance suite runs against it, and `pnpm test:integration` exercises the database lifecycle against the Cursor emulator: lost responses, stale run metadata, queue outages, ownership boundaries, cleared chats, worker restart, overlapping polls, and cancellation races.

## Payments

Bots can buy things with their user's wallet. Each user connects their own wallet, and every purchase asks them to approve it in the wallet provider's app or page before any card or token exists. Card numbers, security codes and payment tokens go straight to the merchant; they never reach the model, chat history, tool results, or logs.

The default is `PAYMENT_WALLET_PROVIDER=none`. Core workflows do not require a wallet, and with none configured users see nothing related to payments.

### Enable Link

Configure the API and worker with the same values:

```dotenv
PAYMENT_WALLET_PROVIDER=link
# Optional. Defaults to Link's public sign-in client.
PAYMENT_WALLET_CLIENT_ID=
```

Users then see a Link connect button in Settings. Connecting opens Link's sign-in page with a code to confirm. Once connected, bots get `request_purchase`, `purchase_status` and `paid_request`. Each request names the amount and reason; the user approves or denies it in Link. A purchase also counts against the user's [spending limit](./approvals.md#spending-limit), if they set one, before Link is asked.

Link is available to users in the US and Canada only.

Unknown or blank values fall back to `none` instead of failing at boot.

### How a purchase is paid

- **Card.** Approval issues a single-use card. The bot types it into the checkout on the purchase's own HTTPS origin, in the page or in a known payment provider's frame on it.
- **Pay token.** A Stripe checkout that accepts Link pay tokens says so in the page snapshot, with its merchant account. The bot requests the purchase for that account, and after approval hands the token to the checkout, which then shows the user's saved Link card. Tokens expire 30 minutes after approval.
- **Paid HTTP requests.** `paid_request` sends an HTTPS request. If the server answers `402 Payment Required` with a Machine Payments Protocol challenge for Stripe, the amount comes from the challenge and the user approves it; the bot then sends the request again and it carries the payment. Other payment methods are never paid. The request is stored encrypted until it is sent, it may not carry credentials or cookies, and redirects are reported instead of followed. A payment token is used once; a refused paid request needs a new approval.

### Disconnecting

Disconnecting in Settings revokes the connection with the provider. If the provider revokes it first (for example, the user signs out of the connection in Link), purchase tools stop working until the user connects again.

### Offline wallet verification

`PAYMENT_WALLET_PROVIDER=emulator` runs an in-process wallet for development and tests. Sign-in completes immediately; purchases are approved on the next status check, and amounts above 1,000.00 are denied. It fills the test card `4242 4242 4242 4242`, issues fake pay tokens, and pays Stripe challenges in 402 responses with a fake token. A shared conformance suite runs against the emulator and against the Link adapter backed by a fake Link API and a fake paid API, without network calls.
