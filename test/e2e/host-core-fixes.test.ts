// Core v0.1 host fixes: a prompt refused before its turn starts (no auth) ends that turn and leaves
// the outbox, concurrent opens of one agent share one session, corrupt state files are moved aside,
// durable hooks fired during shutdown wait for the next start, and hooks see parentId and labels.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { NOOP_PEER_API } from "../../daemon/peers.ts";
import { createPluginRuntime } from "../../daemon/plugin-loader.ts";
import { AgentInputError, authHint } from "../../host/pi-agent-host.ts";
import type { AgentEvent, HookAgent, TurnOutcome } from "../../sdk/plugin.ts";
import { call, createHarness, say } from "../support/core-harness.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0).reverse()) {
    await h.stop().catch(() => undefined);
    h.cleanup();
  }
});

async function harness(options: Partial<Parameters<typeof createHarness>[0]> = {}): Promise<Harness> {
  const h = await createHarness({ brains: { echo: (view) => say(`echo ${view.last.text}`) }, ...options });
  harnesses.push(h);
  return h;
}

async function waitFor<T>(check: () => T | undefined | null | false, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("a prompt refused before its turn starts", { timeout: 20000 }, () => {
  it("ends the promised turn as failed, fires agent.turn.after, and drops the message from the outbox", async () => {
    const h = await harness();
    // A provider with models but no credentials: Pi refuses the prompt before `agent_start`.
    const faux = h.modelRuntime.getModel("faux", "echo")!;
    h.modelRuntime.registerProvider("nokey", {
      baseUrl: faux.baseUrl,
      api: faux.api,
      models: [{ id: "m", name: "m", api: faux.api, reasoning: false, input: ["text"], cost: faux.cost, contextWindow: 1000, maxTokens: 100 }],
    } as never);
    const agent = await h.agents.create({ model: "nokey/m", cwd: h.repo });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    const after: Array<{ turnId: string | null; outcome: TurnOutcome; redelivered: boolean }> = [];
    h.host.addHook("agent.turn.after", (payload) => void after.push(payload as never));

    const { turnId } = await h.agents.send(agent.id, "hello");
    expect(turnId).toMatch(/^turn-/);
    const ended = await waitFor(() => events.find((e) => e.type === "turn.ended"));
    expect(ended).toMatchObject({ type: "turn.ended", agentId: agent.id, turnId, outcome: { kind: "failed" } });
    const message = (ended as { outcome: { error: { message: string } } }).outcome.error.message;
    expect(message).toContain("No API key found for nokey");
    expect(message).toContain("auth.json");
    expect(message).not.toContain("/login");
    await waitFor(() => after.length > 0);
    expect(after[0]).toMatchObject({ turnId, outcome: { kind: "failed" }, redelivered: false });
    expect(events.some((e) => e.type === "turn.started")).toBe(false);
    // Not re-sent (and failed again) at every start.
    expect(h.host.agents.get(agent.id)!.outbox ?? []).toEqual([]);
    const onDisk = JSON.parse(readFileSync(path.join(h.root, "host", "state", "agents", `${agent.id}.json`), "utf8"));
    expect(onDisk.record.outbox ?? []).toEqual([]);
    await waitFor(() => h.agents.get(agent.id)!.status === "idle");
  });

  it("rewrites Pi's /login advice and leaves other messages alone", () => {
    const hinted = authHint("No API key found for openai.\n\nUse /login to log into a provider via OAuth or API key. See:\n  docs/providers.md");
    expect(hinted).toMatch(/^No API key found for openai\. Set the provider's API key/);
    expect(hinted).toContain("$PIMON_HOME/auth.json");
    expect(authHint(`Authentication failed for "x". Credentials may have expired. Run '/login x' to re-authenticate.`)).not.toContain("/login");
    expect(authHint("rate limited")).toBe("rate limited");
  });
});

describe("a send whose session cannot open", { timeout: 20000 }, () => {
  it("rejects and leaves nothing in the outbox to replay at the next start", async () => {
    const first = await harness({ brains: { echo: () => say("ok"), ghost: () => say("ok") } });
    const agent = await first.agents.create({ model: "faux/ghost", cwd: first.repo });
    await first.stop();
    // No brain for "ghost" any more: opening its session throws.
    const second = await harness({ root: first.root });
    await expect(second.agents.send(agent.id, "hello")).rejects.toThrow("Unknown model");
    expect(second.host.agents.get(agent.id)!.outbox ?? []).toEqual([]);
    second.host.flush();
    const saved = JSON.parse(readFileSync(path.join(first.root, "host", "state", "agents", `${agent.id}.json`), "utf8"));
    expect(saved.record.outbox ?? []).toEqual([]);
  });
});

describe("creating agents", { timeout: 20000 }, () => {
  it("needs an absolute, existing cwd", async () => {
    const h = await harness();
    await expect(h.agents.create({ model: "faux/echo", cwd: "repo" })).rejects.toBeInstanceOf(AgentInputError);
    await expect(h.agents.create({ model: "faux/echo", cwd: path.join(h.repo, "nope") })).rejects.toThrow("not an existing directory");
    const agent = await h.agents.create({ model: "faux/echo", cwd: h.repo });
    await expect(h.agents.update(agent.id, { cwd: "relative" })).rejects.toThrow("absolute");
    expect(h.agents.list().map((a) => a.id)).toEqual([agent.id]);
  });

  it("hands hooks the agent's parentId and labels", async () => {
    const h = await harness();
    const seen: HookAgent[] = [];
    h.host.addHook("agent.create.after", ({ agent }: { agent: HookAgent }) => void seen.push(agent));
    const parent = await h.agents.create({ model: "faux/echo", cwd: h.repo });
    const child = await h.agents.create({ model: "faux/echo", cwd: h.repo, parentId: parent.id, labels: { role: "worker" } });
    await waitFor(() => seen.length === 2);
    expect(seen[1]).toMatchObject({ id: child.id, parentId: parent.id, labels: { role: "worker" } });
    expect(seen[0]).toMatchObject({ parentId: null, labels: {} });
  });
});

describe("opening sessions", { timeout: 20000 }, () => {
  it("shares one open between a send and a reload of a closed agent", async () => {
    const first = await harness();
    const agent = await first.agents.create({ model: "faux/echo", cwd: first.repo });
    await first.stop();
    const h = await harness({ root: first.root });
    expect(h.host.liveCount()).toBe(0);
    let inFlight = 0;
    let most = 0;
    h.host.addHook("agent.open.before", async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
      inFlight -= 1;
    });
    await Promise.all([h.agents.send(agent.id, "one"), h.agents.reload(agent.id), h.agents.reload(agent.id)]);
    expect(most).toBe(1);
    expect(h.host.liveCount()).toBe(1);
    await h.host.waitIdle(agent.id);
  });
});

describe("loading state", { timeout: 20000 }, () => {
  it("moves corrupt state files aside instead of failing the start, and never reuses ids", async () => {
    const first = await harness();
    const keep = await first.agents.create({ model: "faux/echo", cwd: first.repo });
    const broken = await first.agents.create({ model: "faux/echo", cwd: first.repo });
    await first.stop();
    const state = path.join(first.root, "host", "state");
    writeFileSync(path.join(state, "agents", `${broken.id}.json`), "{ torn");
    writeFileSync(path.join(state, "index.json"), "not json");

    const h = await harness({ root: first.root });
    expect(h.agents.list().map((a) => a.id)).toEqual([keep.id]);
    // A fresh index is on disk at once: a kill before the first save must not lose every agent.
    expect(JSON.parse(readFileSync(path.join(state, "index.json"), "utf8")).nextId).toBeGreaterThan(1_000_000);
    expect(readdirSync(path.join(state, "agents")).some((f) => f.startsWith(`${broken.id}.json.`) && f.endsWith(".corrupt"))).toBe(true);
    expect(readdirSync(state).some((f) => f.startsWith("index.json.") && f.endsWith(".corrupt"))).toBe(true);
    expect(h.host.log.some((line) => line.includes("is not valid JSON"))).toBe(true);
    // The index is rewritten; new ids are past every old one.
    const next = await h.agents.create({ model: "faux/echo", cwd: h.repo });
    expect(Number(next.id.split("-")[1])).toBeGreaterThan(1_000_000);
    const { turnId } = await h.agents.send(next.id, "hi");
    expect(Number(turnId!.split("-")[1])).toBeGreaterThan(1_000_000);
    expect(existsSync(path.join(state, "index.json"))).toBe(true);
  });
});

describe("shutting down", { timeout: 20000 }, () => {
  it("keeps durable hooks fired after holdHooks for the next start, without using up a delivery", async () => {
    const first = await harness();
    const agent = await first.agents.create({ model: "faux/echo", cwd: first.repo });
    first.host.holdHooks();
    await first.agents.archive(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Held: the event layer's hook never ran.
    expect(first.events.bus.recent("agent/archived")).toEqual([]);
    await first.stop();

    const h = await harness({ root: first.root });
    const archived = await waitFor(() => h.events.bus.recent("agent/archived").find((e) => (e.payload as { agentId?: string }).agentId === agent.id));
    expect(archived).toBeTruthy();
    expect(h.recovered.redelivered).toBe(1);
  });
});

describe("plugin runtime cleanup", { timeout: 20000 }, () => {
  it("stops a plugin's sources and remote agent subscriptions when the plugin stops", async () => {
    const h = await harness();
    let unsubscribed = 0;
    const peers = {
      ...NOOP_PEER_API,
      agents: () => ({ subscribe: () => () => void (unsubscribed += 1) }) as never,
    };
    const runtime = createPluginRuntime({ host: h.host, events: h.events, pluginsDir: path.join(h.root, "rt-plugins"), peers });
    let started = 0;
    let stopped = 0;
    let stopReturned: unknown;
    await runtime.start({
      name: "cleanup",
      apiVersion: 1,
      async start(ctx) {
        ctx.events.sources.registerType({
          type: "tick",
          summary: "test",
          options: z.object({}),
          start: () => {
            started += 1;
            return { stop: () => void (stopped += 1) };
          },
        });
        stopReturned = await ctx.events.sources.start({ type: "tick", name: "a", enabled: true, options: {} });
        ctx.peers.agents("remote").subscribe(() => {});
        return {};
      },
    });
    expect(started).toBe(1);
    expect(typeof stopReturned).toBe("function");
    await runtime.stopOne("cleanup");
    expect(stopped).toBe(1);
    expect(unsubscribed).toBe(1);
  });
});

describe("loading a lost or malformed index", { timeout: 20000 }, () => {
  for (const [name, index] of [
    ["missing", undefined],
    ["null", "null"],
    ["an array", "[]"],
    ["a bad nextId", JSON.stringify({ nextId: "x", nextTurn: 1, nextRequest: 1 })],
  ] as const) {
    it(`rebuilds from the agent files when the index is ${name}, never reusing an id`, async () => {
      const first = await harness();
      const old = await first.agents.create({ model: "faux/echo", cwd: first.repo });
      await first.stop();
      const state = path.join(first.root, "host", "state");
      const indexFile = path.join(state, "index.json");
      if (index === undefined) rmSync(indexFile);
      else writeFileSync(indexFile, index);

      const h = await harness({ root: first.root });
      expect(h.agents.list().map((a) => a.id)).toEqual([old.id]);
      if (index !== undefined) expect(readdirSync(state).some((f) => f.startsWith("index.json.") && f.endsWith(".corrupt"))).toBe(true);
      const next = await h.agents.create({ model: "faux/echo", cwd: h.repo });
      expect(next.id).not.toBe(old.id);
      expect(Number(next.id.split("-")[1])).toBeGreaterThan(1_000_000);
      expect(h.agents.get(old.id)).not.toBeNull();
      expect(JSON.parse(readFileSync(indexFile, "utf8")).nextId).toBeGreaterThan(1_000_000);
    });
  }
});

describe("a refused prompt and the outbox", { timeout: 20000 }, () => {
  it("drops only its own message, not an unrelated one it happens to contain", async () => {
    const h = await harness();
    const faux = h.modelRuntime.getModel("faux", "echo")!;
    h.modelRuntime.registerProvider("nokey", {
      baseUrl: faux.baseUrl,
      api: faux.api,
      models: [{ id: "m", name: "m", api: faux.api, reasoning: false, input: ["text"], cost: faux.cost, contextWindow: 1000, maxTokens: 100 }],
    } as never);
    const agent = await h.agents.create({ model: "nokey/m", cwd: h.repo });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    // Waiting from an earlier start (e.g. not yet re-sent).
    h.host.agents.get(agent.id)!.outbox = [{ id: "msg-pending", text: "hi" }];
    await h.agents.send(agent.id, "say hi there");
    await waitFor(() => events.find((e) => e.type === "turn.ended"));
    expect(h.host.agents.get(agent.id)!.outbox).toEqual([{ id: "msg-pending", text: "hi" }]);
  });
});

describe("settings changed while a session opens", { timeout: 20000 }, () => {
  it("reloads an open still in flight so it does not come up with the old settings", async () => {
    const first = await harness();
    const agent = await first.agents.create({ model: "faux/echo", cwd: first.repo });
    await first.stop();
    const h = await harness({ root: first.root });
    const prompts: Array<string | undefined> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.host.addHook("agent.open.before", async () => {
      prompts.push(h.host.agents.get(agent.id)!.systemPrompt?.text);
      if (prompts.length === 1) await gate;
    });
    const sent = h.agents.send(agent.id, "one");
    await waitFor(() => prompts.length === 1);
    const updated = h.agents.update(agent.id, { systemPrompt: { mode: "append", text: "NEW" } });
    release();
    await Promise.all([sent, updated]);
    expect(prompts).toEqual([undefined, "NEW"]);
    await h.host.waitIdle(agent.id);
  });
});

describe("reset in line with sends", { timeout: 20000 }, () => {
  it("runs after a send already in progress, so the send never lands on a closed session", async () => {
    const first = await harness();
    const agent = await first.agents.create({ model: "faux/echo", cwd: first.repo });
    await first.stop();
    const h = await harness({ root: first.root });
    const order: string[] = [];
    h.host.addHook("agent.open.before", async () => {
      order.push("open");
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    h.host.addHook("agent.close.after", () => void order.push("close"));
    const sent = h.agents.send(agent.id, "one").then(() => order.push("sent"));
    const reset = h.agents.reset(agent.id).then(() => order.push("reset"));
    await Promise.all([sent, reset]);
    expect(order.slice(0, 3)).toEqual(["open", "sent", "close"]);
    expect(order.at(-1)).toBe("reset");
    expect(h.host.agents.get(agent.id)!.outbox ?? []).toEqual([]);
  });
});

describe("reload in line with sends", { timeout: 20000 }, () => {
  it("finishes closing the running session before a send arriving with it can open another", async () => {
    const h = await harness({
      brains: { asker: (view) => (view.last.role === "toolResult" ? say("done") : call("write", { path: "note.txt", content: "hi" })) },
    });
    const agent = await h.agents.create({ model: "faux/asker", cwd: h.repo });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    await h.agents.send(agent.id, "go");
    // Mid-turn: the write waits for a permission answer, so the session is streaming.
    await waitFor(() => events.some((e) => e.type === "permission.requested"));
    const order: string[] = [];
    h.agents.subscribe((event) => void (event.type === "closed" && order.push("closed")));
    h.host.addHook("agent.open.before", () => void order.push("open"));
    await Promise.all([h.agents.reload(agent.id), h.agents.send(agent.id, "again")]);
    expect(order.slice(0, 2)).toEqual(["closed", "open"]);
    expect(order.filter((o) => o === "open")).toHaveLength(1);
  });
});
