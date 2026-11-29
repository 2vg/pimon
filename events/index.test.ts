import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { HookApi } from "../sdk/plugin.ts";
import { createEventLayer } from "./index.ts";
import type { SourceType } from "./sources.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function layer() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "events-index-"));
  dirs.push(dir);
  const hooks = { on: () => () => {} } as unknown as HookApi;
  const events = await createEventLayer({
    agents: { get: () => undefined, send: async () => {} } as never,
    hooks,
    dataDir: dir,
    schedulerIntervalMs: 0,
  });
  return events;
}

describe("topic reservation", () => {
  it("keeps a prefix reserved until every holder let go, and disposers are idempotent", async () => {
    const events = await layer();
    const a = events.api.reserveTopics(["chat/"]);
    const b = events.api.reserveTopics(["chat"]);
    a();
    a();
    expect(events.reservedTopics()).toContain("chat/");
    b();
    expect(events.reservedTopics()).not.toContain("chat/");
    events.stop();
  });
});

describe("source types", () => {
  const type = (name: string): SourceType => ({
    type: name,
    summary: "t",
    options: z.object({}),
    start: () => ({ stop() {} }),
  });

  it("validates the name, refuses core roots, and reserves <type>/ until disposed", async () => {
    const events = await layer();
    for (const bad of ["Bad Name", "", "agent", "bus", "schedule", "timer", "source", "webhook"]) {
      expect(() => events.sources.registerType(type(bad)), bad).toThrow();
    }
    const dispose = events.api.sources.registerType(type("feed")) as unknown as () => void;
    expect(events.reservedTopics()).toContain("feed/");
    dispose();
    expect(events.reservedTopics()).not.toContain("feed/");
    events.stop();
  });

  it("rejects an invalid config at start", async () => {
    const events = await layer();
    const failed: unknown[] = [];
    events.bus.subscribe("source/failed", (event) => failed.push(event.payload));
    await events.sources.start({ name: "../evil", type: "webhook", enabled: true, options: {} });
    expect(failed).toHaveLength(1);
    events.stop();
  });
});
