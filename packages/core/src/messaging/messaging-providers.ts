const PROVIDER_NAMES: Record<string, string> = {
  sendblue: "iMessage",
  slack: "Slack",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  lark: "Feishu",
  photon: "iMessage (Photon)",
  teams: "Microsoft Teams",
  discord: "Discord",
};

/** User-facing name of a messaging provider (falls back to the raw id). */
export function messagingProviderName(provider: string): string {
  // Extra named Telegram bots mount as "telegram-<name>".
  const telegramBot = /^telegram-(.+)$/.exec(provider)?.[1];
  if (telegramBot) return `Telegram (${telegramBot})`;
  // Extra named Photon projects mount as "photon-<name>".
  const photonProject = /^photon-(.+)$/.exec(provider)?.[1];
  if (photonProject) return `iMessage (${photonProject})`;
  return PROVIDER_NAMES[provider] ?? provider;
}

/** The provider among `providers` a user names by its id or its name ("Slack"); null for none. */
export function messagingProviderNamed(name: string, providers: readonly string[]): string | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  return (
    providers.find(
      (provider) =>
        provider.toLowerCase() === wanted ||
        messagingProviderName(provider).toLowerCase() === wanted,
    ) ?? null
  );
}

/** Whether a catalog app shares its name with one of the chat apps people can connect here. */
export function isAvailableChatApp(
  app: { name: string; slug: string },
  chatApps: readonly string[],
): boolean {
  const appNames = new Set(
    chatApps.flatMap((provider) => {
      // A named extra line mounts as "<id>-<name>" and is still that app.
      const base = Object.keys(PROVIDER_NAMES).find((id) => provider.startsWith(`${id}-`));
      return [provider, base ?? provider].flatMap((id) => [
        id.toLowerCase(),
        messagingProviderName(id).toLowerCase(),
      ]);
    }),
  );
  return [app.name, app.slug].some((name) => appNames.has(name.trim().toLowerCase()));
}

/** Per-message provider label, narrowed to a recognized transport when available. */
export function messagingProviderLabel(provider: string, transport?: string): string {
  if (provider === "sendblue" && ["iMessage", "SMS", "RCS"].includes(transport ?? "")) {
    return transport!;
  }
  return messagingProviderName(provider);
}

/** The chat apps whose messages start a routine under their own trigger name, in menu order. */
export const ROUTINE_MESSAGE_APPS = ["slack", "teams", "discord"] as const;
export type RoutineMessageApp = (typeof ROUTINE_MESSAGE_APPS)[number];

export function isRoutineMessageApp(provider: string): provider is RoutineMessageApp {
  return (ROUTINE_MESSAGE_APPS as readonly string[]).includes(provider);
}

/**
 * The chat apps a routine's trigger menu offers on a deployment with `providers`: each one it has,
 * or with none the first, unavailable, so the menu still shows that a message can start a routine.
 */
export function routineMessageApps(
  providers: readonly string[],
): Array<
  | { provider: RoutineMessageApp; available: true }
  | { provider: (typeof ROUTINE_MESSAGE_APPS)[0]; available: false }
> {
  const available = ROUTINE_MESSAGE_APPS.filter((provider) => providers.includes(provider));
  return available.length > 0
    ? available.map((provider) => ({ provider, available: true }))
    : [{ provider: ROUTINE_MESSAGE_APPS[0], available: false }];
}

/**
 * compat-shim(after v0.16.0): the one chat app the first workspace connections knew. A client or
 * server from before a status listed its `providers` means this app by `available`.
 */
export const LEGACY_INSTALL_PROVIDER = "slack";

/** A chat app whose workspaces people connect, and how its direct messages reach a bot. */
export type ConnectableChatApp = {
  provider: string;
  /**
   * `workspace`: only through a connected workspace. `personal`: each person links their own with
   * a code, whether or not a workspace is connected.
   */
  directMessages: "workspace" | "personal";
};

/** A chat app that connects workspaces, as an installations status lists it for one person. */
export type PersonalChatApp = ConnectableChatApp & {
  personalLinkAvailable: boolean;
  /** Whether this person may connect a workspace of it from the open Space. Absent means yes. */
  canConnect?: boolean | undefined;
};

/**
 * The chat apps that connect workspaces, from an installations status, each with whether this
 * person can link their own direct messages on it. An older server sends no `providers` and means
 * the first such app by `available`.
 */
export function connectableChatApps(status: {
  available: boolean;
  personalLinkAvailable?: boolean | undefined;
  providers?: ReadonlyArray<PersonalChatApp> | undefined;
}): PersonalChatApp[] {
  if (status.providers) return [...status.providers];
  // compat-shim(after v0.16.0): read the fields an older server sends.
  return status.available
    ? [
        {
          provider: LEGACY_INSTALL_PROVIDER,
          directMessages: "workspace",
          personalLinkAvailable: Boolean(status.personalLinkAvailable),
        },
      ]
    : [];
}

/**
 * The ways to connect each app: with a code, by connecting a workspace, or both. Connecting a
 * workspace replaces the code where direct messages only arrive through one.
 */
export function messagingConnectOptions(
  providers: readonly string[],
  connectable: readonly ConnectableChatApp[],
) {
  const workspaces = new Map(connectable.map((app) => [app.provider, app.directMessages]));
  return [...new Set([...providers, ...workspaces.keys()])].flatMap((provider) => {
    const directMessages = workspaces.get(provider);
    const link = { provider, method: "link" as const };
    const install = { provider, method: "install" as const };
    if (!directMessages) return [link];
    return directMessages === "personal" && providers.includes(provider)
      ? [link, install]
      : [install];
  });
}

/** The chat apps a person can connect on this deployment, by provider id. */
export function availableChatApps(
  providers: readonly string[],
  connectable: readonly ConnectableChatApp[],
): string[] {
  return [
    ...new Set(messagingConnectOptions(providers, connectable).map(({ provider }) => provider)),
  ];
}

/** What a chat app calls the group a workspace connection adds, where it is not a workspace. */
const WORKSPACE_KINDS: Record<string, "organization" | "server"> = {
  teams: "organization",
  discord: "server",
};

/** What `provider` calls the group a workspace connection adds, for the words that offer one. */
export function chatAppWorkspaceKind(provider: string): "workspace" | "organization" | "server" {
  return WORKSPACE_KINDS[provider] ?? "workspace";
}

/** How messaging settings list one chat app that connects workspaces, under its saved ones. */
export type WorkspaceChatApp = {
  provider: string;
  /**
   * Its direct messages link with a code, on rows listed with its workspaces. Otherwise its
   * linked accounts are listed there as they are, and a workspace row links direct messages.
   */
  personalLink: boolean;
  /**
   * How a workspace is connected: `row` from a row of the app's own while it has no saved workspace
   * or code link here, `add` from a row after those, null when this person cannot connect one.
   */
  connect: "row" | "add" | null;
  /** This person can link their direct messages through a teammate's workspace. */
  memberLink: boolean;
};

/**
 * The chat-app list in messaging settings: apps that connect a workspace, each with its saved
 * workspaces and, when its direct messages are personal, its code link; then one row per app
 * linked with a code; then linked accounts on apps no longer offered.
 */
export function messagingChatApps<Identity extends { provider: string }>(input: {
  providers: readonly string[];
  connectable: readonly (ConnectableChatApp & Partial<PersonalChatApp>)[];
  installations: readonly { provider: string }[];
  identities: readonly Identity[];
}) {
  const options = messagingConnectOptions(input.providers, input.connectable);
  const offered = (method: "link" | "install") =>
    options.filter((option) => option.method === method).map(({ provider }) => provider);
  const installable = offered("install");
  const linkable = offered("link");
  const saved = new Set(input.installations.map(({ provider }) => provider));
  const apps = new Map(input.connectable.map((app) => [app.provider, app]));
  // An app with saved workspaces is listed with them, even when it also links with a code.
  const workspaceApps = [...new Set([...installable, ...saved])]
    .map((provider): WorkspaceChatApp => {
      const app = apps.get(provider);
      const personalLink = app?.directMessages === "personal" && linkable.includes(provider);
      return {
        provider,
        personalLink,
        connect:
          installable.includes(provider) && app?.canConnect !== false
            ? personalLink || saved.has(provider)
              ? "add"
              : "row"
            : null,
        memberLink:
          app?.directMessages === "workspace" &&
          Boolean(app.personalLinkAvailable) &&
          input.providers.includes(provider),
      };
    })
    // One this person may not connect is listed only for what they can still do with it.
    .filter((app) => app.connect || app.memberLink || saved.has(app.provider));
  const listed = new Set(workspaceApps.map(({ provider }) => provider));
  const linkProviders = linkable.filter((provider) => !listed.has(provider));
  return {
    workspaceApps,
    linkProviders,
    otherIdentities: input.identities.filter(
      ({ provider }) => !listed.has(provider) && !linkProviders.includes(provider),
    ),
  };
}

/**
 * The open Space's bots a person may pick for their own chat connections: moving a workspace and
 * linking direct messages both take only a bot of theirs. Every bot where the server does not say
 * whose it is.
 */
export function messagingBotChoices<Bot extends { mine?: boolean | undefined }>(
  bots: readonly Bot[],
): Bot[] {
  return bots.filter((bot) => bot.mine !== false);
}

/**
 * Whether a connected workspace's "Change bot" offers the open Space's `bots`: it can move, there
 * is another of the person's own to move to, and it answers as one of them. A connection whose bot
 * is not among them lives in another Space, whose bots these are not.
 */
export function canChangeWorkspaceBot(
  installation: { botId: string; botChangeable?: boolean | undefined },
  bots: readonly { id: string; mine?: boolean | undefined }[],
): boolean {
  const choices = messagingBotChoices(bots);
  return (
    Boolean(installation.botChangeable) &&
    choices.length > 1 &&
    choices.some((bot) => bot.id === installation.botId)
  );
}
