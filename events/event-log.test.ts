import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type BusEvent, EventBus } from "./bus.ts";
import { EventLog } from "./event-log.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const day1 = Date.UTC(2026, 10, 1, 12);

function logWith(days: BusEvent[][]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "event-log-"));
  dirs.push(dir);
  days.forEach((events, index) => {
    const name = new Date(day1 + index * DAY).toISOString().slice(0, 10);
    writeFileSync(path.join(dir, `${name}.jsonl`), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  });
  const bus = new EventBus({ load: () => ({}), save: () => {} });
  return new EventLog(dir, bus, 30, () => day1 + days.length * DAY);
}

const event = (id: string, topic: string, timestamp: number): BusEvent => ({
  id,
  topic,
  source: "t",
  trust: "internal",
  timestamp,
  payload: null,
  hop: 0,
});

describe("EventLog.query", () => {
  const days = [
    [event("a1", "x/1", day1), event("a2", "y/1", day1 + 1)],
    [event("b1", "x/2", day1 + DAY), event("b2", "x/3", day1 + DAY + 1)],
    [event("c1", "y/2", day1 + 2 * DAY), event("c2", "x/4", day1 + 2 * DAY + 1)],
  ];

  it("returns the newest `limit` matches across day files, oldest first", () => {
    const log = logWith(days);
    expect(log.query().map((e) => e.id)).toEqual(["a1", "a2", "b1", "b2", "c1", "c2"]);
    expect(log.query({ limit: 3 }).map((e) => e.id)).toEqual(["b2", "c1", "c2"]);
    expect(log.query({ topic: "x/#", limit: 3 }).map((e) => e.id)).toEqual(["b1", "b2", "c2"]);
    expect(log.query({ limit: 0 })).toEqual([]);
    expect(log.query({ limit: Number.NaN })).toEqual([]);
    expect(log.query({ limit: 1.5 })).toHaveLength(2);
    log.close();
  });

  it("respects `since` within and across day files", () => {
    const log = logWith(days);
    expect(log.query({ since: day1 + DAY + 1 }).map((e) => e.id)).toEqual(["b2", "c1", "c2"]);
    expect(log.query({ since: day1 + 2 * DAY, topic: "x/#" }).map((e) => e.id)).toEqual(["c2"]);
    log.close();
  });
});
