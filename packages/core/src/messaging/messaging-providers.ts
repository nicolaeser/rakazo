const PROVIDER_NAMES: Record<string, string> = {
  sendblue: "iMessage",
  slack: "Slack",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  lark: "Feishu",
  photon: "iMessage (Photon)",
  teams: "Microsoft Teams",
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
export const ROUTINE_MESSAGE_APPS = ["slack", "teams"] as const;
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

/**
 * The chat apps that connect workspaces, from an installations status, each with whether this
 * person can link their own direct messages on it. An older server sends no `providers` and means
 * the first such app by `available`.
 */
export function connectableChatApps(status: {
  available: boolean;
  personalLinkAvailable?: boolean | undefined;
  providers?: ReadonlyArray<ConnectableChatApp & { personalLinkAvailable: boolean }> | undefined;
}): Array<ConnectableChatApp & { personalLinkAvailable: boolean }> {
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

/**
 * The chat-app list in messaging settings: apps that connect a workspace, with their saved
 * workspaces, then one row per app linked with a code, then linked accounts on apps no longer
 * offered. An app whose direct messages are personal is in both of the first two.
 */
export function messagingChatApps<Identity extends { provider: string }>(input: {
  providers: readonly string[];
  connectable: readonly ConnectableChatApp[];
  installations: readonly { provider: string }[];
  identities: readonly Identity[];
}) {
  const options = messagingConnectOptions(input.providers, input.connectable);
  const installable = options
    .filter(({ method }) => method === "install")
    .map(({ provider }) => provider);
  // An app with saved workspaces is listed with them, even when it also links with a code.
  const installProviders = [
    ...new Set([...installable, ...input.installations.map(({ provider }) => provider)]),
  ];
  const personal = new Set(
    input.connectable
      .filter(({ directMessages }) => directMessages === "personal")
      .map(({ provider }) => provider),
  );
  const linkProviders = options
    .filter(
      ({ method, provider }) =>
        method === "link" && (personal.has(provider) || !installProviders.includes(provider)),
    )
    .map(({ provider }) => provider);
  return {
    installable,
    installProviders,
    linkProviders,
    otherIdentities: input.identities.filter(
      ({ provider }) => !installProviders.includes(provider) && !linkProviders.includes(provider),
    ),
  };
}
