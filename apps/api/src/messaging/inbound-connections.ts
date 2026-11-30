import type { MessagingInboundConnection, RealtimeFanout } from "@rakazo/adapter-kit";
import {
  abortableDelay,
  anySignal,
  deadlineSignal,
  MAX_RETRY_AFTER_MS,
  WakeLatch,
  withAbort,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { LeaseHeldError, LeaseLostError, withLease } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";

export interface InboundConnectionTiming {
  /** How long a holder's lease outlives its last renewal. */
  leaseTtlMs: number;
  /** How often a process without the lease looks whether it lapsed. */
  standbyRetryMs: number;
  /** The first wait before a lost connection is opened again; it doubles with each loss in a row. */
  reopenMinMs: number;
  reopenMaxMs: number;
  /** A connection that stayed open this long starts the waits over at the first one. */
  stableAfterMs: number;
  /** How long a connection gets to close once it is told to. */
  closeTimeoutMs: number;
}

/**
 * A platform rations how often a bot may open a session (1,000 a day is a common budget) and
 * punishes a bot that exceeds it, so a lost connection is never opened again sooner than 30 s
 * later, doubling to 10 min. A connection that fails at once every time is opened 6 times in its
 * first 15.5 min and every 10 min after: under 150 times a day. The waits start over only after
 * 10 min of an open connection, and the densest pattern that allows (open for 10 min, then lost
 * three times at once, over and over) is 4 opens every 17.5 min: under 330 a day.
 */
export const INBOUND_CONNECTION_TIMING: InboundConnectionTiming = {
  // A crashed holder blocks takeover for up to this long, and messages sent meanwhile are lost,
  // so it is short. Shorter buys little: the lease is renewed every fifth of it, one small write
  // every 6 s, and a database pause of four fifths of it already costs the holder its connection.
  leaseTtlMs: 30_000,
  // Only the safety net behind the handover signal, for a holder that crashed.
  standbyRetryMs: 30_000,
  reopenMinMs: 30_000,
  reopenMaxMs: 10 * 60_000,
  stableAfterMs: 10 * 60_000,
  closeTimeoutMs: 10_000,
};

/** Never sooner than `ms`, and up to a quarter later so processes do not act together. */
function spread(ms: number, random: () => number): number {
  return Math.round(ms * (1 + random() / 4));
}

/** The wait an error states before a new attempt (`retryAfterMs`), capped; anything else is none. */
function statedWaitMs(error: unknown): number {
  const stated =
    typeof error === "object" && error !== null && "retryAfterMs" in error
      ? error.retryAfterMs
      : undefined;
  return typeof stated === "number" && Number.isFinite(stated) && stated > 0
    ? Math.min(stated, MAX_RETRY_AFTER_MS)
    : 0;
}

/**
 * Decides how long a process waits before it opens a lost connection again: the first wait,
 * doubling with each loss in a row up to the longest, and never less than the error states.
 */
export function createReopenSchedule(
  timing: Pick<InboundConnectionTiming, "reopenMinMs" | "reopenMaxMs" | "stableAfterMs">,
  random: () => number = Math.random,
): { waitAfterLoss: (openForMs: number, error: unknown) => number } {
  let losses = 0;
  return {
    waitAfterLoss(openForMs, error) {
      if (openForMs >= timing.stableAfterMs) losses = 0;
      const backoff = Math.min(timing.reopenMinMs * 2 ** losses, timing.reopenMaxMs);
      losses += 1;
      return Math.max(spread(backoff, random), statedWaitMs(error));
    },
  };
}

/**
 * Holds each connection open in exactly one of the deployment's processes. The process holding a
 * connection's lease runs it; the others stand by and take over when the holder lets go or its
 * lease lapses. `stop` closes this process's connections, releases their leases and starts
 * nothing after.
 */
export function holdInboundConnections(options: {
  prisma: PrismaClient;
  connections: readonly MessagingInboundConnection[];
  /** Tells standbys the moment a holder lets go. Without it they find out at their next look. */
  realtime?: Pick<RealtimeFanout, "publish" | "subscribe">;
  timing?: Partial<InboundConnectionTiming>;
  random?: () => number;
}): { stop: () => Promise<void> } {
  const { prisma, realtime, random = Math.random } = options;
  const timing = { ...INBOUND_CONNECTION_TIMING, ...options.timing };
  const stopping = new AbortController();
  // Ends a lease whose connection will not close, so it lapses instead of being renewed.
  const abandoned = new AbortController();

  const hold = async (connection: MessagingInboundConnection): Promise<void> => {
    const log = getLogger();
    const key = connection.key;
    const leaseKey = `messaging-inbound:${key}`;
    const turn = new WakeLatch();
    const unfollow = await bestEffort(
      "follow messaging inbound handovers",
      realtime?.subscribe(leaseKey, () => turn.wake()),
    );
    // Kept across leases: however this process came to hold the connection again, it opens it
    // no sooner than the schedule allows after the last time it lost it.
    const schedule = createReopenSchedule(timing, random);
    let openNotBefore = 0;

    const keepOpen = async (signal: AbortSignal): Promise<void> => {
      while (!signal.aborted) {
        // Waiting under the lease keeps standbys from stepping in one after another, each
        // opening a session of its own.
        const waitMs = openNotBefore - Date.now();
        if (waitMs > 0) await abortableDelay(waitMs, signal);
        if (signal.aborted) return;
        const openedAt = Date.now();
        let error: unknown;
        try {
          await connection.run(signal);
          error = new Error("The connection closed without being told to");
        } catch (caught) {
          error = caught;
        }
        if (stopping.signal.aborted) return;
        const retryInMs = schedule.waitAfterLoss(Date.now() - openedAt, error);
        openNotBefore = Date.now() + retryInMs;
        // Closed because the lease was lost: the next holder opens it.
        if (signal.aborted) return;
        log.error("messaging inbound connection lost", { connection: key, retryInMs, error });
      }
    };

    let closed: Promise<void> = Promise.resolve();
    while (!stopping.signal.aborted) {
      let held = false;
      try {
        await withLease(
          prisma,
          leaseKey,
          { ttlMs: timing.leaseTtlMs, signal: abandoned.signal },
          (lease) => {
            held = true;
            log.info("messaging inbound connection held", { connection: key });
            closed = keepOpen(anySignal([lease.signal, stopping.signal]));
            return closed;
          },
        );
        // Only a stop ends the work under a lease still held, and the lease is released by now.
        log.info("messaging inbound connection let go", { connection: key, reason: "stopped" });
        await bestEffort("signal messaging inbound handover", realtime?.publish(leaseKey, ""));
      } catch (error) {
        if (stopping.signal.aborted) break;
        if (held && error instanceof LeaseLostError) {
          log.info("messaging inbound connection let go", {
            connection: key,
            reason: "lease lost",
          });
          // This process may take the lease again, and it must never have two connections open.
          const inTime = await settledWithin(closed, timing.closeTimeoutMs, stopping.signal);
          if (!inTime && !stopping.signal.aborted) {
            log.error("messaging inbound connection did not close after its lease was lost", {
              connection: key,
            });
            await bestEffort(
              "close messaging inbound connection",
              withAbort(closed, stopping.signal),
            );
          }
          continue;
        }
        const retryInMs = spread(timing.standbyRetryMs, random);
        if (!(error instanceof LeaseHeldError)) {
          log.error("messaging inbound connection lease unavailable", {
            connection: key,
            retryInMs,
            error,
          });
        }
        await turn.wait(retryInMs, stopping.signal);
      }
    }
    await bestEffort("close messaging inbound connection", withAbort(closed, abandoned.signal));
    await bestEffort("stop following messaging inbound handovers", unfollow?.());
  };

  const holders = Promise.all(
    options.connections.map((connection) =>
      hold(connection).catch((error: unknown) => {
        getLogger().error("messaging inbound connection holder failed", {
          connection: connection.key,
          error,
        });
      }),
    ),
  );
  let stopped: Promise<void> | undefined;
  return {
    stop: () => {
      stopped ??= (async () => {
        stopping.abort();
        if (await settledWithin(holders, timing.closeTimeoutMs)) return;
        getLogger().error("messaging inbound connections did not close; their leases will lapse");
        abandoned.abort();
      })();
      return stopped;
    },
  };
}

/** Whether `task`, which never rejects, settled before `ms` passed or `signal` aborted. */
async function settledWithin(
  task: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return withAbort(task, deadlineSignal(ms, signal)).then(
    () => true,
    () => false,
  );
}
