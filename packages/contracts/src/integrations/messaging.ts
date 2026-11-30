import * as z from "zod";
import { Id } from "../ids.js";

export const MessagingLinkedIdentitySchema = z.object({
  id: Id,
  provider: z.string(),
  address: z.string(),
  botId: Id,
  botName: z.string(),
});

export const MessagingInstallationSummarySchema = z.object({
  id: Id,
  provider: z.string(),
  workspaceName: z.string(),
  botId: Id,
  botName: z.string().optional(),
  /**
   * Whoever holds the connection can move it to another of their bots. Absent where it cannot
   * move, and on older servers.
   */
  botChangeable: z.boolean().optional(),
  /**
   * Whether its bot also answers the direct messages of people in the workspace who linked no bot
   * of their own. Absent where the chat app has no such choice, and on older servers.
   */
  answersDirectMessages: z.boolean().optional(),
});
export type MessagingInstallationSummary = z.infer<typeof MessagingInstallationSummarySchema>;
/** A chat app whose workspaces people connect on this deployment. */
export const MessagingConnectableProviderSchema = z.object({
  provider: z.string(),
  /**
   * `workspace`: direct messages reach a bot only through a connected workspace. `personal`: each
   * person links their own direct messages with a code, whether or not a workspace is connected.
   */
  directMessages: z.enum(["workspace", "personal"]),
  /**
   * This person can link their own direct messages: for `workspace`, when a teammate's workspace
   * in this space accepts the link; always for `personal`.
   */
  personalLinkAvailable: z.boolean(),
  /**
   * Whether this person may connect a workspace of it from the open Space. Absent on older
   * servers, where anyone may.
   */
  canConnect: z.boolean().optional(),
});
export type MessagingConnectableProvider = z.infer<typeof MessagingConnectableProviderSchema>;
export const MessagingInstallationsStatusSchema = z.object({
  /**
   * compat-shim(after v0.16.0): whether the first app that connected workspaces can be, for
   * clients that know only that one. Newer clients read `providers`.
   */
  available: z.boolean(),
  /** compat-shim(after v0.16.0): that app's `personalLinkAvailable`, for the same clients. */
  personalLinkAvailable: z.boolean().optional(),
  /** Every chat app that connects workspaces here. Absent on older servers. */
  providers: z.array(MessagingConnectableProviderSchema).optional(),
  installations: z.array(MessagingInstallationSummarySchema),
});
export type MessagingInstallationsStatus = z.infer<typeof MessagingInstallationsStatusSchema>;

export const MessagingStatusSchema = z.object({
  enabled: z.boolean(),
  /** Messaging platforms mounted on this deployment (sendblue, slack, …). */
  providers: z.array(z.string()),
  /** Where to send a link code, by provider, for platforms reached through one line. */
  addresses: z.record(z.string(), z.string()).optional(),
  /** True when unknown senders auto-provision their own accounts. */
  openSignup: z.boolean(),
  /** The caller's linked chat apps, one entry per (provider, address). */
  identities: z.array(MessagingLinkedIdentitySchema),
});
export type MessagingStatus = z.infer<typeof MessagingStatusSchema>;

export const MessagingChannelMembershipSchema = z.object({
  /** One row per linked identity: the same group can hold two of the caller's. */
  id: Id,
  channelId: Id,
  /** Which of the caller's linked chat apps this membership belongs to. */
  identityId: Id,
  provider: z.string(),
  name: z.string().nullable(),
  status: z.enum(["invited", "approved", "declined", "left"]),
  memberCount: z.number().int().nonnegative(),
});
export type MessagingChannelMembership = z.infer<typeof MessagingChannelMembershipSchema>;

export const MessagingAgentConnectionSchema = z.object({
  id: Id,
  /** The caller's own bot on this connection. */
  botId: Id,
  peerBotName: z.string(),
  peerOwnerLabel: z.string(),
  status: z.enum(["pending", "approved", "declined", "revoked"]),
  /** true when the caller's bot is the target (only the target can respond). */
  incoming: z.boolean(),
});
export type MessagingAgentConnection = z.infer<typeof MessagingAgentConnectionSchema>;
