import type {
  ArtifactStore,
  JobPublisher,
  JobQueueOrder,
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingSurface,
  RealtimeFanout,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { MessagingDelivery, MessagingWorkspaces, TeamChat } from "@rakazo/adapters";
import { applyMessagingOutboundStatus, createMessagingTeamChatHistory } from "@rakazo/adapters";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import { transcribeInboundVoice } from "../calls/voice.js";
import { storeInboundAttachment } from "../content/artifacts.js";
import type { AppEnv } from "../env.js";
import type { InboundAttachmentStore } from "./inbound-attachments.js";
import { holdInboundConnections } from "./inbound-connections.js";
import { createDownloadBudget } from "./intake/download-budget.js";
import { DOWNLOAD_BUDGET_FILES } from "./intake/limits.js";
import { createMessagingInboundHandler } from "./messaging-inbound.js";
import { createMessagingReceipts } from "./messaging-receipts.js";
import { mountMessagingWebhookRoutes } from "./messaging-webhook.js";
import { TeamChatBridge } from "./team-chat-bridge.js";
import { createTeamChatInboundHandler, receiveWorkspaceDirect } from "./team-chat-inbound.js";
import { prefersTeamChatSurface } from "./team-chat-startup.js";

/**
 * Messaging and team chat for one API process; `stopReceiving` ends polling while replies still
 * send, and `stop` also hands direct messages still settling to their backup jobs and ends
 * receipts.
 */
export async function startMessagingRuntime({
  app,
  prisma,
  events,
  realtime,
  jobs,
  sandbox,
  secrets,
  artifacts,
  env,
  messaging,
  messagingInstallations,
  delivery,
  teamChat,
}: {
  app: Hono;
  prisma: PrismaClient;
  events: ThreadEvents;
  /** Lets the next process take a held inbound connection over the moment this one lets go. */
  realtime?: Pick<RealtimeFanout, "publish" | "subscribe">;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancelIn"> & JobQueueOrder;
  sandbox: SandboxProvider;
  secrets: SecretStore;
  artifacts: ArtifactStore;
  env: AppEnv;
  messaging: MessagingSurface;
  messagingInstallations: MessagingWorkspaces | undefined;
  delivery: MessagingDelivery;
  teamChat: TeamChat;
}): Promise<{ stopReceiving: () => Promise<void>; stop: () => Promise<void> }> {
  // Shared with stop so a shutdown during retry delays does not restart polling.
  let messagingStopped = false;
  let clearMessagingRetryDelay: (() => void) | undefined;
  const receipts = createMessagingReceipts(messaging);
  const stores = createInboundAttachmentStores({
    prisma,
    artifacts,
    maxUploadSizeBytes: env.maxUploadSizeBytes,
  });
  const inboundDeps = {
    prisma,
    events,
    jobs,
    delivery,
    sandbox,
    provision: (request) => provisionMessagingIdentity(prisma, request),
    openSignup: env.messagingOpenSignup,
    answerUnlinked: (event) => answerUnlinked(event),
    acknowledge: receipts.acknowledge,
    storeAttachment: stores.direct,
    transcribe: ({ spaceId, userId, audio, mimeType, signal }) =>
      transcribeInboundVoice(
        {
          prisma,
          secrets,
          env: {
            mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
            deploymentVoice: env.deploymentVoice,
          },
        },
        { spaceId, userId },
        { audio, mimeType, signal },
      ),
  } satisfies Parameters<typeof createMessagingInboundHandler>[0];
  const inbound = createMessagingInboundHandler(inboundDeps);
  const platforms = messaging.platforms();
  const teamRoomsOnly = new Set(
    platforms
      .filter((platform) => platform.capabilities.teamRoomsOnly)
      .map((platform) => platform.provider),
  );
  const teamChatPlatforms = new Map(
    platforms.map((platform) => [
      platform.provider,
      {
        homeWorkspaceId: platform.homeWorkspaceId,
        teamRoomsOnly: platform.capabilities.teamRoomsOnly,
      },
    ]),
  );
  /**
   * Everything team chat does not take: a person's own direct messages and the groups they link.
   * A platform whose groups are team rooms only has none of those, so its room is dropped here.
   */
  const personal = async (event: MessagingInboundMessage) => {
    if (!event.isDirect && teamRoomsOnly.has(event.provider)) {
      getLogger().info("messaging inbound dropped", {
        reason: "room of no connected workspace",
        provider: event.provider,
      });
      return;
    }
    await inbound(event);
  };
  const handleTeamChatInbound = createTeamChatInboundHandler(inboundDeps, personal, teamChat);
  const bridges = new Map<string, TeamChatBridge>();
  /**
   * One bridge per chat app, bot and connected workspace; it holds no timers, so it is never
   * stopped. `checked` is a connection the caller looks up, active, for each message it brings.
   */
  const bridgeFor = (
    provider: string,
    botId: string,
    installation?: { id: string; workspaceId: string; checked: boolean },
  ) => {
    const key = JSON.stringify([provider, installation?.id ?? `static:${botId}`]);
    let bridge = bridges.get(key);
    if (!bridge) {
      bridge = new TeamChatBridge({
        prisma,
        teamChat,
        jobs,
        fetchThreadHistory: createMessagingTeamChatHistory(messaging),
        storeAttachment: stores.teamChat,
        providerId: provider,
        botId,
        workspaceId: installation?.workspaceId,
        isAvailable:
          installation && !installation.checked
            ? async () => Boolean(await messagingInstallations?.isActive(installation.id))
            : undefined,
        acknowledge: receipts.acknowledge,
      });
      bridges.set(key, bridge);
    }
    return bridge;
  };
  /** A connected workspace's bot answers its people who linked no bot of their own. */
  const answerUnlinked = async (event: MessagingInboundMessage): Promise<boolean> => {
    const routed = await messagingInstallations?.routeDirect(event);
    if (!routed?.installationBotId || !routed.installationId || !routed.workspaceId) return false;
    await receiveWorkspaceDirect(
      bridgeFor(routed.provider, routed.installationBotId, {
        id: routed.installationId,
        workspaceId: routed.workspaceId,
        checked: true,
      }),
      routed,
    );
    return true;
  };
  const handleInbound = async (received: MessagingInboundEvent) => {
    if (received.type === "workspace_removed") {
      await messagingInstallations?.removeWorkspace(received.provider, received.workspaceId);
      return;
    }
    if (received.type === "status") {
      await applyMessagingOutboundStatus(prisma, received);
      return;
    }
    // A workspace connected on the deployment's own registration arrives like any room of it.
    const connected = await messagingInstallations?.routeRoom(received);
    const event = connected ?? received;
    if (event.installationBotId && !event.isDirect) {
      if (!event.installationId || !event.workspaceId) return;
      await handleTeamChatInbound(
        bridgeFor(event.provider, event.installationBotId, {
          id: event.installationId,
          workspaceId: event.workspaceId,
          checked: Boolean(connected),
        }),
        event,
      );
      return;
    }
    if (
      !event.installationBotId &&
      env.teamChatBotId &&
      prefersTeamChatSurface(event, env.teamChatBotId, teamChatPlatforms.get(event.provider))
    ) {
      await handleTeamChatInbound(bridgeFor(event.provider, env.teamChatBotId), event);
      return;
    }
    await personal(event);
  };
  messaging.onInbound((event) => runAsSystem("messaging inbound", () => handleInbound(event)));
  mountMessagingWebhookRoutes(app, { messaging });
  // A platform that receives over a connection instead of webhooks: one process of the
  // deployment holds each, since every process that opened one would receive every message.
  const inboundConnections = holdInboundConnections({
    prisma,
    connections: messaging.inboundConnections?.() ?? [],
    realtime,
  });
  // Start polling adapters now rather than on the first webhook or send; a second poller
  // elsewhere would fight this one for Telegram's single getUpdates slot. Bounded retries
  // cover transient startup failures, otherwise polling-only bots stay dark.
  const messagingInitTask = (async () => {
    const delayMs = [0, 2_000, 10_000];
    for (let attempt = 0; attempt < delayMs.length; attempt += 1) {
      if (messagingStopped) return;
      if (delayMs[attempt]! > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs[attempt]);
          clearMessagingRetryDelay = () => {
            clearTimeout(timer);
            clearMessagingRetryDelay = undefined;
            resolve();
          };
        });
        clearMessagingRetryDelay = undefined;
      }
      if (messagingStopped) return;
      try {
        await messaging.initialize?.();
        return;
      } catch (error) {
        getLogger().error(
          attempt === delayMs.length - 1
            ? "messaging surface initialize failed"
            : "messaging surface initialize failed; retrying",
          error,
        );
      }
    }
  })();
  const stopReceiving = async () => {
    // First, while the process is surely still up: the backup jobs of direct messages still
    // settling are due soon, should it be killed before `stop` hands them over.
    const handOffPrepared = inbound.prepareHandOff();
    // Messages sent while no process holds a connection are lost, so the next one takes over now.
    const connectionsLetGo = inboundConnections.stop();
    messagingStopped = true;
    clearMessagingRetryDelay?.();
    await messagingInitTask.catch(() => undefined);
    await messaging.stopReceiving?.();
    await connectionsLetGo;
    await handOffPrepared;
  };
  return {
    stopReceiving,
    stop: async () => {
      await stopReceiving();
      // Downloads still running here get what is left of the grace; then their jobs take over.
      await inbound.handOffPending();
      receipts.stop();
      await messaging.shutdown?.();
    },
  };
}

/**
 * The attachment stores of one process. Direct-message files share its download budget and take
 * the time they need; team-chat files keep their short wait outside it, so they never queue
 * behind a direct message's video.
 */
export function createInboundAttachmentStores(deps: {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  maxUploadSizeBytes: number;
}): { direct: InboundAttachmentStore; teamChat: InboundAttachmentStore } {
  const downloadBudget = createDownloadBudget(DOWNLOAD_BUDGET_FILES * deps.maxUploadSizeBytes);
  const store =
    (budget?: typeof downloadBudget): InboundAttachmentStore =>
    ({ spaceId, userId, ...input }) =>
      storeInboundAttachment(
        { ...deps, ...(budget ? { downloadBudget: budget } : {}) },
        { spaceId, userId },
        input,
      );
  return { direct: store(downloadBudget), teamChat: store() };
}
