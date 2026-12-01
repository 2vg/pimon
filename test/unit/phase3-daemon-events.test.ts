// Regression tests for Phase 3 events/ and daemon/ bug fixes.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withSessionCwd } from "../../daemon/plugin-loader.ts";
import { EventBus } from "../../events/bus.ts";
import { parseCron } from "../../events/cron.ts";
import { EventLog } from "../../events/event-log.ts";
import { HostAdapter } from "../../events/host-adapter.ts";
import { SourceHost } from "../../events/sources.ts";
import type { HookApi } from "../../sdk/plugin.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-p3-"));
  dirs.push(dir);
  return dir;
}

describe("events/cron fixes", () => {
  it("does not include Sunday (0) in day-of-week step ranges like 1/2", () => {
    const match = parseCron("0 9 * * 1/2");
    // 2026-11-29 is Sunday, 11-30 is Monday, 12-01 Tue, 12-02 Wed, 12-04 Fri, 12-05 Sat
    expect(match(new Date(2026, 10, 29, 9, 0))).toBe(false); // Sun
    expect(match(new Date(2026, 10, 30, 9, 0))).toBe(true);  // Mon (1)
    expect(match(new Date(2026, 11, 1, 9, 0))).toBe(false);  // Tue (2)
    expect(match(new Date(2026, 11, 2, 9, 0))).toBe(true);   // Wed (3)
    expect(match(new Date(2026, 11, 4, 9, 0))).toBe(true);   // Fri (5)
  });

  it("treats */1 as wildcard (any) so `0 9 */1 * 1` only matches Mondays", () => {
    const match = parseCron("0 9 */1 * 1");
    expect(match(new Date(2026, 10, 30, 9, 0))).toBe(true);  // Mon
    expect(match(new Date(2026, 11, 1, 9, 0))).toBe(false);  // Tue
  });
});

describe("events/bus state durability", () => {
  it("keeps in-memory state unchanged when stateStore.save() throws", () => {
    let fail = false;
    const bus = new EventBus({
      load: () => ({ k: "initial" }),
      save: () => {
        if (fail) throw new Error("disk full");
      },
    });
    fail = true;
    expect(() => bus.setState("k", "updated")).toThrow("disk full");
    expect(bus.getState("k")).toBe("initial");
  });

  it("returns empty array for fractional limit < 1 in recent()", () => {
    const bus = new EventBus({ load: () => ({}), save: () => {} });
    bus.publish({ topic: "a/b", source: "t" });
    expect(bus.recent("#", 0.5)).toEqual([]);
  });
});

describe("events/event-log boundary guards", () => {
  it("returns null from sinceId for NaN days or limit instead of scanning all files", () => {
    const bus = new EventBus({ load: () => ({}), save: () => {} });
    const log = new EventLog(tmp(), bus);
    const ev = bus.publish({ topic: "x/1", source: "t" });
    expect(log.sinceId(ev.id, { days: Number.NaN })).toBeNull();
    expect(log.sinceId(ev.id, { limit: Number.NaN })).toBeNull();
    expect(log.query({ since: Number.NaN })).toHaveLength(1);
    log.close();
  });
});

describe("events/host-adapter wake merging & durable dedupe", () => {
  it("preserves prior wake chain/hop on concurrent steer and deduplicates redelivered durable hooks", async () => {
    const bus = new EventBus({ load: () => ({}), save: () => {} });
    const hooksMap = new Map<string, Array<(payload: any) => unknown>>();
    const hooks: HookApi = {
      on(name, handler) {
        hooksMap.set(name, [...(hooksMap.get(name) ?? []), handler]);
        return () => {};
      },
    };
    const agent = { id: "a1", workspaceId: null, parentId: null, provider: "pi", model: "m", cwd: "/", title: null, background: false, labels: {}, metadata: {} };
    const adapter = new HostAdapter(bus, {
      get: () => ({ ...agent, status: "running", pendingPermissions: [], archivedAt: null, activeTurn: null, currentModeId: null, thinkingLevel: null, sessionFile: null, options: null, createdAt: "", updatedAt: "" }),
      send: async () => ({}),
    });
    adapter.register(hooks);

    for (const h of hooksMap.get("agent.turn.before") ?? []) await h({ agent, turnId: "t1" });
    await adapter.sendToAgent({
      agentId: "a1",
      text: "first",
      ruleId: "rule-a",
      behavior: "steer",
      unarchive: false,
      cause: { id: "e1", topic: "x", source: "s", trust: "external", timestamp: 1, payload: null, hop: 2, chain: ["rule-root"] },
    });
    await adapter.sendToAgent({
      agentId: "a1",
      text: "second",
      ruleId: "rule-b",
      behavior: "steer",
      unarchive: false,
      cause: { id: "e2", topic: "y", source: "s", trust: "external", timestamp: 2, payload: null, hop: 0, chain: [] },
    });
    const anc = adapter.ancestry("a1");
    expect(anc?.hop).toBe(3);
    expect(anc?.chain).toEqual(["rule-root", "rule-a", "rule-b"]);

    // Durable redelivery with same deliveryId is deduplicated.
    const seen: string[] = [];
    bus.subscribe("agent/turn/completed", (ev) => seen.push(ev.id));
    for (const h of hooksMap.get("agent.turn.after") ?? []) {
      await h({ agent, turnId: "t1", outcome: { kind: "completed" }, deliveryId: "hook-99", redelivered: false });
      await h({ agent, turnId: "t1", outcome: { kind: "completed" }, deliveryId: "hook-99", redelivered: true });
    }
    expect(seen).toHaveLength(1);
  });
});

describe("events/sources start/stop race safety", () => {
  it("prevents concurrent double-start and cleans up if stopped mid-start", async () => {
    const bus = new EventBus({ load: () => ({}), save: () => {} });
    const host = new SourceHost(bus, { route: () => () => {} }, tmp());
    let starts = 0;
    let stops = 0;
    let resolveStart!: () => void;
    host.registerType({
      type: "slow",
      summary: "slow",
      options: { parse: (v: unknown) => v } as never,
      async start() {
        starts += 1;
        await new Promise<void>((r) => {
          resolveStart = r;
        });
        return { stop: () => { stops += 1; } };
      },
    });
    const p1 = host.start({ type: "slow", name: "one", enabled: true, options: {} });
    const p2 = host.start({ type: "slow", name: "one", enabled: true, options: {} });
    await p2;
    expect(starts).toBe(1);
    host.stop();
    resolveStart();
    await p1;
    expect(stops).toBe(1);
  });
});

describe("daemon/plugin-loader Proxy provider wrapper", () => {
  it("preserves ES #private fields and live instance state through withSessionCwd", () => {
    class PrivateProvider {
      #secret = 42;
      id = "priv";
      getSecret() {
        return this.#secret;
      }
      streamSimple(_m: unknown, _c: unknown, opts?: Record<string, unknown>) {
        return { secret: this.#secret, cwd: opts?.cwd };
      }
    }
    const wrapped = withSessionCwd(new PrivateProvider() as unknown as Record<string, unknown>, () => "/target") as unknown as PrivateProvider;
    expect(wrapped.getSecret()).toBe(42);
    expect(wrapped.streamSimple({}, {}, { sessionId: "s1" })).toEqual({ secret: 42, cwd: "/target" });
  });
});
