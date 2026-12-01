import { randomUUID } from "node:crypto";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { MessagingDelivery } from "@rakazo/adapters";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  provisionMessagingIdentity,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessagingInboundHandler } from "./messaging-inbound.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

// A platform's message can reach two API processes at once: handed over again after a 5xx, or
// received by both while a held connection changes hands. Each process has its own handler, and
// neither's in-memory state knows the other's delivery.
describe.skipIf(!enabled)("one direct message delivered to two processes (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });
  beforeEach(async () => {
    identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "test", address: `twice-${randomUUID()}` }),
    );
  });
  afterEach(async () => {
    await system.messagingIdentity.deleteMany({ where: { userId: identity.userId } });
    await system.organization.deleteMany({ where: { id: identity.spaceId } });
    await system.user.deleteMany({ where: { id: identity.userId } });
  });
  afterAll(async () => {
    await close?.();
  });

  /** The inbound handler of one process, reading stored messages through `messages`. */
  function processHandler(messages: PrismaClient["message"]) {
    const client = new Proxy(prisma, {
      get: (target, key, receiver) =>
        key === "message" ? messages : Reflect.get(target, key, receiver),
    });
    const jobs = {
      enqueue: vi.fn(async () => undefined),
      enqueueIn: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      cancelIn: vi.fn(async () => undefined),
      pendingUntil: vi.fn(async () => ({ until: null, own: false })),
      lockQueueIn: vi.fn(async () => undefined),
      releaseFollowersIn: vi.fn(async () => undefined),
    };
    const events = createThreadEvents(client);
    const recorder = new MessagingDelivery({
      prisma: client,
      messaging: {} as never,
      events,
      jobs,
      artifacts: { get: vi.fn() },
    });
    const inbound = createMessagingInboundHandler({
      prisma: client,
      events,
      jobs,
      delivery: { recordIn: recorder.recordIn.bind(recorder), send: vi.fn(async () => undefined) },
      sandbox: {} as never,
      provision: vi.fn(),
      openSignup: false,
    });
    return (event: MessagingInboundMessage) => runAsSystem("test inbound", () => inbound(event));
  }

  it("stores one message and starts one run when both receive it at the same time", async () => {
    // Both look for the message before either has stored it, as two processes racing do.
    const bothLooked = deferred();
    let misses = 0;
    const messages = new Proxy(prisma.message, {
      get(target, key, receiver) {
        if (key !== "findUnique") return Reflect.get(target, key, receiver);
        return async (args: Parameters<PrismaClient["message"]["findUnique"]>[0]) => {
          const row = await target.findUnique(args);
          // Only the lookup of this message by its nonce, which is what a second delivery finds.
          if (row || misses >= 2 || !args.where.threadId_clientNonce) return row;
          misses += 1;
          if (misses === 2) bothLooked.resolve();
          await bothLooked.promise;
          return row;
        };
      },
    });
    const event: MessagingInboundMessage = {
      type: "message",
      provider: "test",
      handle: `${identity.address}:h-twice`,
      threadId: `dm-${identity.address}`,
      isDirect: true,
      from: identity.address,
      fromLabel: null,
      channelName: null,
      participants: [],
      content: "what is on today?",
      mediaUrl: null,
    };

    await Promise.all([processHandler(messages)(event), processHandler(messages)(event)]);

    expect(misses).toBe(2);
    expect(
      await system.message.count({ where: { threadId: identity.threadId, role: "user" } }),
    ).toBe(1);
    expect(await system.run.count({ where: { botId: identity.botId } })).toBe(1);
  });
});
