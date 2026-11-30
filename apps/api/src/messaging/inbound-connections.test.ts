import { MessagingInboundConnectionError } from "@rakazo/adapter-kit";
import { MAX_RETRY_AFTER_MS } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { createReopenSchedule, INBOUND_CONNECTION_TIMING } from "./inbound-connections.js";

const DAY_MS = 24 * 60 * 60_000;
/** The shortest waits the schedule ever gives. */
const soonest = () => 0;

describe("reopen schedule of a held inbound connection", () => {
  it("waits 30 s after the first loss and doubles up to 10 min", () => {
    const schedule = createReopenSchedule(INBOUND_CONNECTION_TIMING, soonest);

    expect(Array.from({ length: 7 }, () => schedule.waitAfterLoss(0, new Error("lost")))).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
    ]);
  });

  it("spreads a wait up to a quarter longer, never shorter", () => {
    const latest = createReopenSchedule(INBOUND_CONNECTION_TIMING, () => 1);

    expect(latest.waitAfterLoss(0, new Error("lost"))).toBe(37_500);
  });

  it("starts over only after a connection stayed open for 10 min", () => {
    const schedule = createReopenSchedule(INBOUND_CONNECTION_TIMING, soonest);
    schedule.waitAfterLoss(0, new Error("lost"));

    expect(schedule.waitAfterLoss(10 * 60_000 - 1, new Error("lost"))).toBe(60_000);
    expect(schedule.waitAfterLoss(10 * 60_000, new Error("lost"))).toBe(30_000);
  });

  it("waits as long as the error states when that is longer, up to the longest wait honored", () => {
    const stated = (retryAfterMs: number) =>
      createReopenSchedule(INBOUND_CONNECTION_TIMING, soonest).waitAfterLoss(
        0,
        new MessagingInboundConnectionError("session starts used up", { retryAfterMs }),
      );

    expect(stated(120_000)).toBe(120_000);
    expect(stated(1_000)).toBe(30_000);
    expect(stated(DAY_MS)).toBe(MAX_RETRY_AFTER_MS);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -5_000, "120000"])(
    "ignores a stated wait of %s",
    (retryAfterMs) => {
      const schedule = createReopenSchedule(INBOUND_CONNECTION_TIMING, soonest);

      expect(schedule.waitAfterLoss(0, { retryAfterMs })).toBe(30_000);
    },
  );

  /** Opens in a day when each connection that stayed open is followed by `losses` lost at once. */
  function opensInADay(openForMs: number, losses: number): number {
    const schedule = createReopenSchedule(INBOUND_CONNECTION_TIMING, soonest);
    let opens = 0;
    for (let at = 0; at < DAY_MS; ) {
      opens += 1;
      at += openForMs + schedule.waitAfterLoss(openForMs, new Error("lost"));
      for (let lost = 0; lost < losses && at < DAY_MS; lost += 1) {
        opens += 1;
        at += schedule.waitAfterLoss(0, new Error("lost"));
      }
    }
    return opens;
  }

  it("opens a connection that fails at once every time under 150 times a day", () => {
    expect(opensInADay(0, 0)).toBeLessThan(150);
  });

  it("opens under 330 times a day however losses and 10 min of staying open alternate", () => {
    const worst = Math.max(
      ...Array.from({ length: 8 }, (_, losses) =>
        opensInADay(INBOUND_CONNECTION_TIMING.stableAfterMs, losses),
      ),
    );

    expect(worst).toBeLessThan(330);
  });
});
