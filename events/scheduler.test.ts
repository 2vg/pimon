import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "./bus.ts";
import { Scheduler, type Wake } from "./scheduler.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MINUTE = 60_000;

function harness(wake: Wake = async () => {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "scheduler-"));
  dirs.push(dir);
  const file = path.join(dir, "schedules.json");
  const bus = new EventBus({ load: () => ({}), save: () => {} });
  const fired: string[] = [];
  bus.subscribe("schedule/#", (event) => void fired.push(event.topic));
  let now = new Date(2026, 10, 25, 8, 0).getTime();
  const clock = { now: () => now, set: (t: number) => (now = t) };
  const make = () => new Scheduler(file, bus, wake, clock.now);
  return { file, fired, clock, make };
}

describe("Scheduler", () => {
  it("starts counting an interval with no recorded start instead of never firing", async () => {
    const { file, fired, clock, make } = harness();
    writeFileSync(file, JSON.stringify({ schedules: [{ id: "every", everyMinutes: 5 }] }));
    const scheduler = make();
    await scheduler.tick();
    expect(fired).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).last.every).toBe(clock.now());
    clock.set(clock.now() + 5 * MINUTE);
    await scheduler.tick();
    expect(fired).toEqual(["schedule/every"]);
  });

  it("tolerates a file without schedules", () => {
    const { file, make } = harness();
    writeFileSync(file, JSON.stringify({ last: {} }));
    expect(make().list()).toEqual([]);
  });

  it("catches up a catch-up cron's first run missed while down", async () => {
    const { fired, clock, make } = harness();
    make().add({ id: "nine", cron: "0 9 * * *", catchUp: true });
    clock.set(new Date(2026, 10, 25, 10, 0).getTime());
    const scheduler = make();
    scheduler.start(1e9);
    scheduler.stop();
    await scheduler.tick();
    expect(fired).toEqual(["schedule/nine"]);
  });

  it("saves every catch-up before firing any, and runs them ahead of the first tick without overlap", async () => {
    let active = 0;
    let most = 0;
    const order: string[] = [];
    const seen: unknown[] = [];
    const { file, clock, make } = harness(async ({ ruleId }) => {
      seen.push(JSON.parse(readFileSync(file, "utf8")).last);
      order.push(ruleId);
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    const first = make();
    first.add({ id: "nine", owner: "a", cron: "0 9 * * *", catchUp: true, task: "t" });
    first.add({ id: "nine-thirty", owner: "a", cron: "30 9 * * *", catchUp: true, task: "t" });
    first.add({ id: "each", owner: "a", cron: "* * * * *", task: "t" });
    clock.set(new Date(2026, 10, 25, 10, 0).getTime());
    const scheduler = make();
    scheduler.start(1e9);
    scheduler.stop();
    await scheduler.tick();
    const upTo = Math.floor(clock.now() / MINUTE) - 1;
    expect(seen[0]).toMatchObject({ "nine@a": upTo, "nine-thirty@a": upTo });
    expect(order).toEqual(["schedule:nine@a", "schedule:nine-thirty@a", "schedule:each@a"]);
    expect(most).toBe(1);
  });

  it("drops an interval's ms cursor when the schedule is replaced by a cron", () => {
    const { file, clock, make } = harness();
    const scheduler = make();
    scheduler.add({ id: "s", everyMinutes: 5 });
    scheduler.add({ id: "s", cron: "0 9 * * *", catchUp: true });
    expect(JSON.parse(readFileSync(file, "utf8")).last.s).toBe(Math.floor(clock.now() / MINUTE) - 1);
    scheduler.add({ id: "s", cron: "0 10 * * *" });
    expect(JSON.parse(readFileSync(file, "utf8")).last.s).toBe(Math.floor(clock.now() / MINUTE) - 1);
  });

  it("does not fire a catch-up cron twice when it is re-added in the minute it fired", async () => {
    const { fired, make } = harness();
    const scheduler = make();
    scheduler.add({ id: "each", cron: "* * * * *", catchUp: true });
    await scheduler.tick();
    scheduler.add({ id: "each", cron: "* * * * *", catchUp: true });
    await scheduler.tick();
    expect(fired).toEqual(["schedule/each"]);
  });

  it("saves a fire before running it", async () => {
    let lastSeen: unknown;
    const { file, clock, make } = harness(async () => {
      lastSeen = JSON.parse(readFileSync(file, "utf8")).last["min@a"];
    });
    const scheduler = make();
    scheduler.add({ id: "min", owner: "a", cron: "* * * * *", task: "t" });
    await scheduler.tick();
    expect(lastSeen).toBe(Math.floor(clock.now() / MINUTE));
  });

  it("never runs two ticks at once", async () => {
    let active = 0;
    let most = 0;
    const { make } = harness(async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    const scheduler = make();
    scheduler.add({ id: "a", owner: "x", cron: "* * * * *", task: "t" });
    scheduler.add({ id: "b", owner: "x", cron: "* * * * *", task: "t" });
    await Promise.all([scheduler.tick(), scheduler.tick()]);
    expect(most).toBe(1);
  });
});
