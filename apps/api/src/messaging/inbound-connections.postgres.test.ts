import { randomBytes } from "node:crypto";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { MessagingInboundConnectionError } from "@rakazo/adapter-kit";
import { InMemoryRealtimeFanout, PostgresRealtimeFanout } from "@rakazo/adapters";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, LeaseHeldError, withLease } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InboundConnectionTiming } from "./inbound-connections.js";
import { holdInboundConnections } from "./inbound-connections.js";
import { startMessagingRuntime } from "./messaging-runtime.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("held inbound connections (PostgreSQL)", () => {
  const prefix = `test-${process.pid}-${randomBytes(3).toString("hex")}`;
  /** Longer than any test advances its timers, so no renewal runs unless a test wants one. */
  const NO_RENEWAL_MS = 60 * 60_000;
  let db: ReturnType<typeof createDb>;
  let sequence = 0;
  const nextKey = () => `${prefix}-${++sequence}`;
  const leaseKey = (key: string) => `messaging-inbound:${key}`;
  const stops: Array<() => Promise<void>> = [];
  const fanouts: RealtimeFanout[] = [];
  const connections: Array<{ end: Deferred }> = [];

  beforeAll(() => {
    db = createDb(databaseUrl!);
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const connection of connections.splice(0)) connection.end.resolve();
    await Promise.all(stops.splice(0).map((stop) => stop()));
    await Promise.all(fanouts.splice(0).map((fanout) => fanout.close()));
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (!db) return;
    await prisma().$executeRaw`DELETE FROM "leases" WHERE "key" LIKE ${`${leaseKey(prefix)}-%`}`;
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  const prisma = () => asSystem(db.prisma);

  /** Generous: a file's first queries open its database connections, slowly on a loaded machine. */
  const eventually = (assertion: () => void | Promise<void>) =>
    vi.waitFor(assertion, { timeout: 10_000, interval: 10 });

  /** Ages the lease as if its holder stopped renewing it a while ago. */
  const lapse = (key: string) =>
    prisma().$executeRaw`
      UPDATE "leases" SET "expiresAt" = now() - interval '1 minute' WHERE "key" = ${leaseKey(key)}`;

  const fenceOf = async (key: string) => {
    const [row] = await prisma().$queryRaw<Array<{ fence: bigint }>>`
      SELECT "fence" FROM "leases" WHERE "key" = ${leaseKey(key)}`;
    return row && Number(row.fence);
  };

  /** `prisma()` that counts the answered attempts to take a lease, and can fail them. */
  const counting = (failTake?: () => Error | undefined) => {
    const client = prisma();
    let takes = 0;
    const counted = new Proxy(client, {
      get(target, name, receiver) {
        if (name !== "$queryRaw") return Reflect.get(target, name, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const take = strings.join("?").includes("INSERT INTO");
          const failure = take ? failTake?.() : undefined;
          if (failure) throw failure;
          const rows = await target.$queryRaw(strings, ...values);
          if (take) takes += 1;
          return rows;
        };
      },
    });
    return { prisma: counted, takes: () => takes };
  };

  /** The Postgres fanout of one process, as the API composes it. */
  const postgresFanout = () => {
    const fanout = new PostgresRealtimeFanout({
      connectionString: databaseUrl!,
      publisher: db.pool,
    });
    fanouts.push(fanout);
    return fanout;
  };

  /**
   * One process of the deployment holding `key`. Its connection stays open until it is told to
   * close; with `closes: false` only the test closes it, as a platform slow to hang up would.
   */
  function startProcess(
    key: string,
    options: {
      prisma?: PrismaClient;
      realtime?: RealtimeFanout;
      timing?: Partial<InboundConnectionTiming>;
      closes?: boolean;
    } = {},
  ) {
    const opened: Array<{ signal: AbortSignal; end: Deferred }> = [];
    const run = vi.fn((signal: AbortSignal) => {
      const end = deferred();
      if (options.closes !== false) signal.addEventListener("abort", () => end.resolve());
      opened.push({ signal, end });
      connections.push({ end });
      return end.promise;
    });
    const { stop } = holdInboundConnections({
      prisma: options.prisma ?? prisma(),
      connections: [{ key, run }],
      realtime: options.realtime,
      timing: options.timing,
      random: () => 0,
    });
    stops.push(stop);
    return { run, opened, stop };
  }

  /** A process whose connection is refused with `error` every time it opens it. */
  function startRefused(key: string, error: Error) {
    const run = vi.fn(async () => {
      throw error;
    });
    const { stop } = holdInboundConnections({
      prisma: prisma(),
      connections: [{ key, run }],
      timing: { leaseTtlMs: NO_RENEWAL_MS },
      random: () => 0,
    });
    stops.push(stop);
    return { run };
  }

  it("opens a connection in only one of two processes that start together", async () => {
    const key = nextKey();
    const first = counting();
    const second = counting();
    const processes = [
      startProcess(key, { prisma: first.prisma }),
      startProcess(key, { prisma: second.prisma }),
    ];

    await eventually(() => expect(first.takes() + second.takes()).toBe(2));
    await eventually(() =>
      expect(processes.map(({ run }) => run.mock.calls.length).sort()).toEqual([0, 1]),
    );
  });

  it("hands a connection over the moment its holder stops, without waiting for the next look", async () => {
    const key = nextKey();
    // The next look is far off, so only the handover signal can bring the standby in.
    const timing = { standbyRetryMs: NO_RENEWAL_MS };
    const holder = startProcess(key, { realtime: postgresFanout(), timing });
    await eventually(() => expect(holder.run).toHaveBeenCalledTimes(1));
    const turnedAway = counting();
    const standby = startProcess(key, {
      prisma: turnedAway.prisma,
      realtime: postgresFanout(),
      timing,
    });
    // Its second look comes from the signal it gets once it listens: from then on only a
    // handover signal brings it in.
    await eventually(() => expect(turnedAway.takes()).toBeGreaterThanOrEqual(2));
    expect(standby.run).not.toHaveBeenCalled();

    await holder.stop();

    expect(holder.opened[0]!.signal.aborted).toBe(true);
    await eventually(() => expect(standby.run).toHaveBeenCalledTimes(1));
    expect(holder.run).toHaveBeenCalledTimes(1);
  });

  it("takes a crashed holder's connection over at the next look after its lease lapsed", async () => {
    const key = nextKey();
    // What a holder whose process died leaves: a lease nothing renews and nothing releases.
    await prisma().$executeRaw`
      INSERT INTO "leases" ("key", "fence", "expiresAt")
      VALUES (${leaseKey(key)}, nextval('leases_fence_seq'), now() + interval '30 seconds')`;
    const turnedAway = counting();
    const standby = startProcess(key, {
      prisma: turnedAway.prisma,
      timing: { standbyRetryMs: 20 },
    });
    await eventually(() => expect(turnedAway.takes()).toBeGreaterThanOrEqual(2));
    expect(standby.run).not.toHaveBeenCalled();

    await lapse(key);

    await eventually(() => expect(standby.run).toHaveBeenCalledTimes(1));
  });

  it("looks again after the database refused its attempt to take the lease, and says so", async () => {
    const key = nextKey();
    const errors = vi.spyOn(getLogger(), "error");
    const outage = new Error("database unavailable");
    let failures = 1;
    const flaky = counting(() => (failures-- > 0 ? outage : undefined));

    const process = startProcess(key, { prisma: flaky.prisma, timing: { standbyRetryMs: 20 } });

    await eventually(() => expect(process.run).toHaveBeenCalledTimes(1));
    expect(errors).toHaveBeenCalledWith("messaging inbound connection lease unavailable", {
      connection: key,
      retryInMs: 20,
      error: outage,
    });
  });

  it("opens a connection that keeps being refused only after each wait, holding its lease meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const key = nextKey();
    const errors = vi.spyOn(getLogger(), "error");
    const refused = new Error("refused");
    const { run } = startRefused(key, refused);
    const lost = (retryInMs: number) =>
      expect(errors).toHaveBeenLastCalledWith("messaging inbound connection lost", {
        connection: key,
        retryInMs,
        error: refused,
      });

    await eventually(() => expect(run).toHaveBeenCalledTimes(1));
    lost(30_000);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(run).toHaveBeenCalledTimes(1);
    // No standby steps in to open a session of its own while this process waits.
    await expect(
      withLease(prisma(), leaseKey(key), { ttlMs: NO_RENEWAL_MS }, async () => undefined),
    ).rejects.toBeInstanceOf(LeaseHeldError);
    await vi.advanceTimersByTimeAsync(5_000);
    await eventually(() => expect(run).toHaveBeenCalledTimes(2));

    lost(60_000);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    await eventually(() => expect(run).toHaveBeenCalledTimes(3));
  });

  it("waits as long as the platform states before opening a refused connection again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const key = nextKey();
    const { run } = startRefused(
      key,
      new MessagingInboundConnectionError("session starts used up", { retryAfterMs: 120_000 }),
    );

    await eventually(() => expect(run).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(115_000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await eventually(() => expect(run).toHaveBeenCalledTimes(2));
  });

  it("opens no second connection in a process that lost its lease before the first has closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const key = nextKey();
    const errors = vi.spyOn(getLogger(), "error");
    const counted = counting();
    const process = startProcess(key, {
      prisma: counted.prisma,
      closes: false,
      timing: { leaseTtlMs: 60_000, closeTimeoutMs: 20 },
    });
    await eventually(() => expect(process.run).toHaveBeenCalledTimes(1));

    await lapse(key);
    // Its next renewal finds the lease gone and tells the connection to close.
    await vi.advanceTimersByTimeAsync(12_000);
    await eventually(() => expect(process.opened[0]!.signal.aborted).toBe(true));
    await eventually(() =>
      expect(errors).toHaveBeenCalledWith(
        "messaging inbound connection did not close after its lease was lost",
        { connection: key },
      ),
    );
    // The lease is free, yet the process leaves it alone while its connection is still open.
    expect(counted.takes()).toBe(1);

    process.opened[0]!.end.resolve();
    await eventually(() => expect(counted.takes()).toBe(2));
    // Holding it again, it still waits before opening a new session.
    expect(process.run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await eventually(() => expect(process.run).toHaveBeenCalledTimes(2));
  });

  it("stops only once the connection has closed and its lease is released, and opens nothing after", async () => {
    const key = nextKey();
    const realtime = new InMemoryRealtimeFanout();
    const process = startProcess(key, { realtime, closes: false });
    await eventually(() => expect(process.run).toHaveBeenCalledTimes(1));

    const stopped = vi.fn();
    const stopping = process.stop().then(stopped);
    await eventually(() => expect(process.opened[0]!.signal.aborted).toBe(true));
    await flush();
    expect(stopped).not.toHaveBeenCalled();
    await expect(fenceOf(key)).resolves.toEqual(expect.any(Number));

    process.opened[0]!.end.resolve();
    await stopping;
    await expect(fenceOf(key)).resolves.toBeUndefined();
    await realtime.publish(leaseKey(key), "");
    await flush();
    expect(process.run).toHaveBeenCalledTimes(1);
    await expect(fenceOf(key)).resolves.toBeUndefined();
  });

  it("stops waiting for a connection that does not close, and says its lease will lapse", async () => {
    const key = nextKey();
    const errors = vi.spyOn(getLogger(), "error");
    const process = startProcess(key, { closes: false, timing: { closeTimeoutMs: 20 } });
    await eventually(() => expect(process.run).toHaveBeenCalledTimes(1));

    await process.stop();

    expect(errors).toHaveBeenCalledWith(
      "messaging inbound connections did not close; their leases will lapse",
    );
  });

  it("holds the messaging surface's connections from the runtime's start until it stops receiving", async () => {
    const key = nextKey();
    const open = deferred<AbortSignal>();
    const messaging = {
      onInbound: vi.fn(),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
      inboundConnections: () => [
        {
          key,
          run: (signal: AbortSignal) => {
            open.resolve(signal);
            return new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve()),
            );
          },
        },
      ],
    };

    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: prisma(),
      events: {} as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: messaging as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: {} as never,
    });
    const signal = await open.promise;
    expect(signal.aborted).toBe(false);

    await runtime.stopReceiving();

    expect(signal.aborted).toBe(true);
    await expect(fenceOf(key)).resolves.toBeUndefined();
  });
});
