// The example plugins under examples/ load the way `pimon plugin add` loads them (a settings.json
// `plugins` entry), work, and leave nothing behind when stopped.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import eventReactor from "../../examples/event-reactor/plugin.ts";
import helloHook from "../../examples/hello-hook/plugin.ts";
import scheduledCheck from "../../examples/scheduled-check/plugin.ts";
import { call, createHarness, type Harness, say, type View } from "../support/core-harness.ts";
import { noExt, ROOT, sourceFiles, specifiersIn, targetOf } from "../support/import-graph.ts";

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

async function waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Calls the example's tool once, then answers.
const brain = (view: View) => (view.last.role === "user" ? call("hello_time", { name: "pimon" }) : say("done"));

async function harnessWith(module: string, extra: Parameters<typeof createHarness>[0] = { brains: {} }, options = {}) {
  const h = await createHarness({ ...extra, plugins: [{ module, options }], pluginBaseDir: ROOT });
  harnesses.push(h);
  return h;
}

describe("example plugins", { timeout: 20_000 }, () => {
  it("import only the public SDK", () => {
    const files = sourceFiles(path.join(ROOT, "examples"));
    expect(files.length).toBe(3);
    const bad = files.flatMap((file) =>
      specifiersIn(file, readFileSync(file, "utf8")).filter((spec) => noExt(targetOf(file, spec)) !== "sdk/plugin"),
    );
    expect(bad).toEqual([]);
    expect([helloHook.name, eventReactor.name, scheduledCheck.name]).toEqual(["hello-hook", "event-reactor", "scheduled-check"]);
  });

  it("hello-hook: serves its route, gives agents its tool and counts turns in its hook", async () => {
    const h = await harnessWith("./examples/hello-hook/plugin.ts", { brains: { echo: brain } });
    expect(h.pluginRuntime.names()).toEqual(["hello-hook"]);
    const route = h.routes.get("GET /plugins/hello-hook/hello")!;
    expect(await route({} as never)).toEqual({ status: 200, body: { hello: "world", turns: { completed: 0, failed: 0, canceled: 0 } } });

    await h.agents.create({ model: "faux/echo", cwd: h.repo, prompt: "what time is it?" });
    await waitFor(async () => ((await route({} as never)) as { body: { turns: { completed: number } } }).body.turns.completed === 1);
    const views = h.viewsOf("echo");
    expect(views[0]!.toolNames).toContain("hello_time");
    expect(views.some((view) => view.last.text.startsWith("Hello, pimon! It is "))).toBe(true);

    expect(await h.pluginRuntime.stopOne("hello-hook")).toBe(true);
    expect(h.routes.has("GET /plugins/hello-hook/hello")).toBe(false);
  });

  it("event-reactor: turns a completed turn into bus state and a derived event", async () => {
    const h = await harnessWith("./examples/event-reactor/plugin.ts", { brains: { echo: () => say("done") } });
    const agent = await h.agents.create({ model: "faux/echo", cwd: h.repo, prompt: "hi" });
    await waitFor(() => h.events.bus.recent("event-reactor/#").length === 1);
    expect(h.events.bus.recent("event-reactor/#")).toMatchObject([
      { topic: "event-reactor/turn-counted", trust: "internal", payload: { agentId: agent.id, total: 1 }, hop: 1 },
    ]);
    expect(h.events.bus.getState("event-reactor/turns")).toBe(1);
    expect(h.events.reservedTopics()).toContain("event-reactor/");

    expect(await h.pluginRuntime.stopOne("event-reactor")).toBe(true);
    expect(h.events.reservedTopics()).not.toContain("event-reactor/");
    h.events.bus.publish({ topic: "agent/turn/completed", source: "host", payload: { agentId: agent.id } });
    expect(h.events.bus.recent("event-reactor/#")).toHaveLength(1);
  });

  it("scheduled-check: reports on each schedule run and removes its schedule on stop", async () => {
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const h = await harnessWith("./examples/scheduled-check/plugin.ts", { brains: {}, now: () => clock }, { everyMinutes: 1 });
    expect(h.events.scheduler.list()).toMatchObject([{ id: "scheduled-check", everyMinutes: 1 }]);

    clock += 60_000;
    await h.events.scheduler.tick();
    expect(h.events.bus.recent("scheduled-check/#")).toMatchObject([
      { topic: "scheduled-check/report", payload: { scheduled: "2026-01-01T00:01:00.000Z", agents: 0, waitingForPermission: [] } },
    ]);

    expect(await h.pluginRuntime.stopOne("scheduled-check")).toBe(true);
    expect(h.events.scheduler.list()).toEqual([]);
    clock += 60_000;
    await h.events.scheduler.tick();
    expect(h.events.bus.recent("scheduled-check/#")).toHaveLength(1);
  });
});
