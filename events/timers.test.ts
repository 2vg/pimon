import { describe, expect, it } from "vitest";
import { type BusEvent, EventBus } from "./bus.ts";
import { parseCron } from "./cron.ts";
import type { Clock } from "./rules.ts";
import { TimerSchema, TimerSource } from "./timers.ts";

/** `early`: like an OS timer, wakes a millisecond before a delay longer than 1 ms. */
function fakeClock(start: number, early = false) {
  let now = start;
  let timers: Array<{ at: number; callback: () => void; done: boolean }> = [];
  const delays: number[] = [];
  const clock: Clock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      delays.push(ms);
      const timer = { at: now + (early && ms > 1 ? ms - 1 : ms), callback, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => {
      (handle as { done: boolean }).done = true;
    },
  };
  function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      const next = timers
        .filter((timer) => !timer.done && timer.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      next.done = true;
      next.callback();
    }
    timers = timers.filter((timer) => !timer.done);
    now = end;
  }
  return { clock, advance, delays };
}

describe("parseCron", () => {
  // Local time, as the daemon runs it. 2026-11-25 is a Wednesday.
  const at = (h: number, m: number, day = 25) => new Date(2026, 10, day, h, m);

  it("matches lists, ranges and steps", () => {
    const weekdayMornings = parseCron("0,30 9-10 * * 1-5");
    expect(weekdayMornings(at(9, 0))).toBe(true);
    expect(weekdayMornings(at(10, 30))).toBe(true);
    expect(weekdayMornings(at(11, 0))).toBe(false);
    expect(weekdayMornings(at(9, 0, 29))).toBe(false); // Sunday
    const everyQuarter = parseCron("*/15 * * * *");
    expect([0, 15, 30, 45].every((m) => everyQuarter(at(3, m)))).toBe(true);
    expect(everyQuarter(at(3, 10))).toBe(false);
  });

  it("treats 7 as Sunday and ORs restricted day fields", () => {
    expect(parseCron("0 0 * * 7")(at(0, 0, 29))).toBe(true);
    const firstOrWednesday = parseCron("0 0 1 * 3");
    expect(firstOrWednesday(at(0, 0, 25))).toBe(true);
    expect(firstOrWednesday(new Date(2026, 11, 1, 0, 0))).toBe(true);
    expect(firstOrWednesday(at(0, 0, 26))).toBe(false);
  });

  it("rejects malformed expressions", () => {
    expect(() => parseCron("* * * *")).toThrow("5 fields");
    expect(() => parseCron("60 * * * *")).toThrow("minute");
    expect(() => parseCron("*/0 * * * *")).toThrow("step");
    for (const bad of ["1,,2 * * * *", "-5 * * * *", "1-2-3 * * * *", "*/2/3 * * * *", "1e1 * * * *", "0x10 * * * *", "1- * * * *", "*/ * * * *"]) {
      expect(() => parseCron(bad), bad).toThrow();
    }
  });
});

describe("TimerSchema", () => {
  it("needs exactly one schedule and a sane interval", () => {
    expect(TimerSchema.safeParse({ id: "t", everyMs: 60_000 }).success).toBe(true);
    expect(TimerSchema.safeParse({ id: "t" }).success).toBe(false);
    expect(TimerSchema.safeParse({ id: "t", everyMs: 60_000, cron: "* * * * *" }).success).toBe(
      false,
    );
    expect(TimerSchema.safeParse({ id: "t", everyMs: 1000 }).success).toBe(false);
    expect(TimerSchema.safeParse({ id: "t", cron: "nope" }).success).toBe(false);
  });
});

describe("TimerSource", () => {
  function harness(start: number, early = false) {
    const bus = new EventBus({ load: () => ({}), save: () => {} });
    const { clock, advance, delays } = fakeClock(start, early);
    const source = new TimerSource(bus, clock);
    const fired: BusEvent[] = [];
    bus.subscribe("timer/#", (event) => fired.push(event));
    return { source, fired, advance, delays, bus };
  }

  it("waits out an interval past setTimeout's 32-bit cap in chunks", () => {
    const everyMs = 2_147_483_647 + 60_000;
    const { source, fired, advance, delays } = harness(0);
    source.load([TimerSchema.parse({ id: "slow", everyMs })]);
    advance(everyMs - 1);
    expect(fired).toHaveLength(0);
    advance(1);
    expect(fired).toHaveLength(1);
    expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
  });

  it("fires a cron minute once even when the timer wakes a millisecond early", () => {
    const start = new Date(2026, 10, 25, 8, 59, 30).getTime();
    const { source, fired, advance } = harness(start, true);
    source.load([TimerSchema.parse({ id: "each", cron: "* * * * *" })]);
    advance(3 * 60_000);
    const minutes = fired.map((event) => Math.floor(Date.parse((event.payload as { firedAt: string }).firedAt) / 60_000));
    expect(new Set(minutes).size).toBe(minutes.length);
    expect(minutes).toHaveLength(4); // 8:59, 9:00, 9:01, 9:02
  });

  it("fires an interval timer every period", () => {
    const { source, fired, advance } = harness(0);
    source.load([TimerSchema.parse({ id: "tick", everyMs: 60_000 })]);
    advance(180_000);
    expect(fired.map((event) => event.topic)).toEqual(["timer/tick", "timer/tick", "timer/tick"]);
    expect(fired[0]).toMatchObject({ source: "timer", hop: 0, payload: { id: "tick" } });
  });

  it("fires a cron timer on matching minutes only", () => {
    const start = new Date(2026, 10, 25, 8, 58, 30).getTime();
    const { source, fired, advance } = harness(start);
    source.load([TimerSchema.parse({ id: "nine", cron: "0 9 * * *" })]);
    advance(5 * 60_000);
    expect(fired).toHaveLength(1);
    const firedAt = (fired[0]!.payload as { firedAt: string }).firedAt;
    expect(new Date(firedAt).getHours()).toBe(9);
    expect(new Date(firedAt).getMinutes()).toBe(0);
  });

  it("stops firing after reload without the timer", () => {
    const { source, fired, advance } = harness(0);
    source.load([TimerSchema.parse({ id: "tick", everyMs: 60_000 })]);
    advance(60_000);
    source.load([]);
    advance(180_000);
    expect(fired).toHaveLength(1);
  });

  it("does not re-arm a timer whose fire reloaded the source", () => {
    const { source, fired, advance, bus } = harness(0);
    bus.subscribe("timer/#", () => source.load([]));
    source.load([TimerSchema.parse({ id: "tick", everyMs: 60_000 })]);
    advance(300_000);
    expect(fired).toHaveLength(1);
  });
});
