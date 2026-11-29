import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext, AgentToolDefinition } from "../sdk/plugin.ts";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type BusEvent, EventBus } from "./bus.ts";
import { type AgentSendRequest, RuleEngine } from "./rules.ts";
import { MAX_RULES_PER_AGENT, RuleFiles } from "./rule-files.ts";
import { CORE_RESERVED_TOPICS, createBusTools, ruleIdFor } from "./bus-tools.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "test-bus-"));
  dirs.push(dir);
  const files = new RuleFiles(dir);
  files.ensure();
  const bus = new EventBus({ load: () => ({}), save: () => {} });
  const sends: AgentSendRequest[] = [];
  const engine = new RuleEngine(bus, { sendToAgent: async (request) => void sends.push(request) });
  const wakes = new Map<
    string,
    { wokenBy: string; causationId: string; hop: number; chain: string[] }
  >();
  const adapter = { ancestry: (agentId: string) => wakes.get(agentId) ?? null };
  const reloadRules = () => engine.load(files.loadAll());
  // As with a plugin that reserved app/ and inbox/ (`EventApi.reserveTopics`).
  const reservedTopics = () => [...CORE_RESERVED_TOPICS, "app/", "inbox/"];
  const tools = new Map(
    createBusTools({ bus, files, adapter, reloadRules, reservedTopics }).map((tool) => [tool.name, tool]),
  );
  async function call(name: string, input: unknown, agentId = "aaaaaaaa-1111") {
    const tool = tools.get(name) as AgentToolDefinition;
    const parsed = tool.input.parse(input);
    const context = { agent: { id: agentId } } as unknown as AgentToolContext;
    return tool.execute(parsed, context);
  }
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };
  return { bus, files, sends, wakes, call, settle, tools };
}

describe("bus tools", () => {
  it("subscribes the calling agent to itself and messages it on a match", async () => {
    const { bus, sends, call, settle } = harness();
    await call("bus_subscribe", {
      name: "watch-build",
      on: "ci/+/finished",
      when: { "payload.ok": false },
      prompt: "Build {{ payload.name }} failed",
    });
    bus.publish({ topic: "ci/web/finished", source: "test", payload: { ok: true, name: "web" } });
    bus.publish({ topic: "ci/app/finished", source: "test", payload: { ok: false, name: "app" } });
    await settle();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ agentId: "aaaaaaaa-1111", ruleId: "aaaaaaaa-1111.watch-build" });
    expect(sends[0]!.text).toMatch(/^Build app failed/);
  });

  it("only lets the owner unsubscribe, and drops the rule", async () => {
    const { bus, sends, call, settle } = harness();
    await call("bus_subscribe", { name: "w", on: "x", prompt: "x happened" });
    await expect(call("bus_unsubscribe", { name: "w" }, "bbbbbbbb-2222")).rejects.toThrow(
      "No agent rule bbbbbbbb-2222.w",
    );
    await call("bus_unsubscribe", { name: "w" });
    bus.publish({ topic: "x", source: "test" });
    await settle();
    expect(sends).toHaveLength(0);
  });

  it("keeps rule ids apart for agents whose ids share a long prefix", async () => {
    const { files, call } = harness();
    for (const id of ["agent-10", "agent-100", "agent-101"]) {
      await call("bus_subscribe", { name: "w", on: "x", prompt: "x" }, id);
    }
    expect(files.agentRules().map((rule) => rule.id).sort()).toEqual([
      "agent-10.w",
      "agent-100.w",
      "agent-101.w",
    ]);
    expect(ruleIdFor("A/B c", "w")).toBe("a-b-c.w");
  });

  it("unsubscribes a rule saved under the old 8-character id", async () => {
    const { files, call } = harness();
    files.addAgentRule("agent-100", { id: "agent-10.w", on: "x", do: [{ type: "agent.send", agentId: "agent-100", prompt: "x" }] });
    await call("bus_unsubscribe", { name: "w" }, "agent-100");
    expect(files.agentRules()).toEqual([]);
  });

  it("unsubscribes even when the person's hand-written rules.json is broken", async () => {
    const { files, call } = harness();
    await call("bus_subscribe", { name: "w", on: "x", prompt: "x" }, "agent-100");
    writeFileSync(files.userFile, '{"rules": [{"id": 5}]}');
    // The rule file is updated; only the reload of the person's broken file then fails (a ZodError on rules[0]).
    await expect(call("bus_unsubscribe", { name: "w" }, "agent-100")).rejects.toThrow(/rules/);
    expect(files.agentRules()).toEqual([]);
  });

  it("caps rules per agent", async () => {
    const { files } = harness();
    for (let i = 0; i < MAX_RULES_PER_AGENT; i += 1) {
      files.addAgentRule("a", { id: `a.r${i}`, on: "x", do: [{ type: "publish", topic: "y" }] });
    }
    expect(() =>
      files.addAgentRule("a", { id: "a.over", on: "x", do: [{ type: "publish", topic: "y" }] }),
    ).toThrow("at most");
  });

  it("refuses reserved and wildcard topics", async () => {
    const { call } = harness();
    await expect(call("bus_publish", { topic: "agent/turn/completed" })).rejects.toThrow(
      "reserved",
    );
    await expect(call("bus_publish", { topic: "app/#" })).rejects.toThrow("cannot contain");
    // The plugin owns app/*: an agent must not fake its events.
    await expect(call("bus_publish", { topic: "app/state/changed" })).rejects.toThrow(
      "reserved",
    );
    // The bare roots match `app/#` subscriptions too.
    // inbox/alerts is the plugin's too: only rules may publish it, not any agent.
    await expect(call("bus_publish", { topic: "inbox/alerts" })).rejects.toThrow("reserved");
    for (const topic of ["app", "agent", "bus", "state", "inbox"]) {
      await expect(call("bus_publish", { topic }), topic).rejects.toThrow("reserved");
    }
    await expect(call("bus_publish", { topic: "apps/x" })).resolves.toBeTruthy();
  });

  it("refuses the topics only the daemon publishes: schedules, timers, sources, webhooks, peers", async () => {
    const { call } = harness();
    for (const topic of ["schedule/daily@x", "timer/t", "source/started", "webhook/ci", "agent/turn/completed", "webhook", "timer", "peer/server/x", "peer"]) {
      await expect(call("bus_publish", { topic }), topic).rejects.toThrow("reserved");
    }
  });

  it("marks what an agent publishes as agent-trusted, whatever its payload claims", async () => {
    const { bus, call } = harness();
    const seen: BusEvent[] = [];
    bus.subscribe("#", (event) => seen.push(event));
    await call("bus_publish", { topic: "team/x", payload: { trust: "internal", text: "hi" } });
    await call("bus_state_set", { key: "k", value: 1 });
    const published = seen.find((e) => e.topic === "team/x")!;
    expect(published.trust).toBe("agent");
    // The payload is data: its own `trust` field vouches for nothing.
    expect(published.payload).toMatchObject({ trust: "internal" });
    expect(seen.find((e) => e.topic === "state/k")!.trust).toBe("agent");
  });

  it("refuses bad subscription patterns and wildcard state keys", async () => {
    const { call } = harness();
    for (const on of ["team/#/done", "team/*", "team//x"]) {
      await expect(call("bus_subscribe", { name: "w", on, prompt: "p" }), on).rejects.toThrow();
    }
    await expect(call("bus_state_set", { key: "a/+", value: 1 })).rejects.toThrow();
    await expect(call("bus_state_set", { key: "a/#", value: 1 })).rejects.toThrow();
  });

  it("keeps a woken agent's chain, so the waking rule ignores what it publishes", async () => {
    const { bus, sends, wakes, call, settle } = harness();
    await call("bus_subscribe", { name: "w", on: "team/task/done", prompt: "done" }, "cccccccc-3");
    const seen: BusEvent[] = [];
    bus.subscribe("team/#", (event) => seen.push(event));
    wakes.set("cccccccc-3", {
      wokenBy: "cccccccc.w",
      causationId: "cause",
      hop: 2,
      chain: ["cccccccc.w"],
    });
    await call("bus_publish", { topic: "team/task/done", payload: { id: 1 } }, "cccccccc-3");
    await settle();
    expect(seen[0]).toMatchObject({
      hop: 2,
      causationId: "cause",
      payload: { wokenBy: "cccccccc.w" },
    });
    expect(sends).toHaveLength(0);
  });

  it("sets and reads shared state", async () => {
    const { call } = harness();
    await call("bus_state_set", { key: "server/pse", value: "offline" });
    await expect(call("bus_state_get", { key: "server/pse" })).resolves.toMatchObject({
      structuredContent: { value: "offline", exists: true },
    });
    await call("bus_state_set", { key: "server/pse", value: null });
    await expect(call("bus_state_get", { key: "server/pse" })).resolves.toMatchObject({
      structuredContent: { exists: false },
    });
  });
});

describe("bus tools, edge cases", () => {
  it("does not wake a subscriber with its own turns or publishes", async () => {
    const { bus, sends, call, settle } = harness();
    await call("bus_subscribe", { name: "turns", on: "agent/turn/completed", prompt: "t" });
    await call("bus_subscribe", { name: "team", on: "team/#", prompt: "o" });
    const self = "aaaaaaaa-1111";
    bus.publish({
      topic: "agent/turn/completed",
      source: "host",
      payload: { agentId: self },
    });
    await call("bus_publish", { topic: "team/note", payload: { n: 1 } });
    await settle();
    expect(sends).toHaveLength(0);
    bus.publish({
      topic: "agent/turn/completed",
      source: "host",
      payload: { agentId: "other" },
    });
    bus.publish({ topic: "team/note", source: "agent:other", payload: {} });
    await settle();
    expect(sends.map((send) => send.ruleId)).toEqual(["aaaaaaaa-1111.turns", "aaaaaaaa-1111.team"]);
  });

  it("needs an explicit null to delete state", async () => {
    const { call } = harness();
    await expect(call("bus_state_set", { key: "k" })).rejects.toThrow("value is required");
  });

  it("drops every rule an archived owner held", () => {
    const { files } = harness();
    files.addAgentRule("a", { id: "a.1", on: "x", do: [{ type: "publish", topic: "y" }] });
    files.addAgentRule("b", { id: "b.1", on: "x", do: [{ type: "publish", topic: "y" }] });
    expect(files.removeAgentRulesOf("a")).toBe(1);
    expect(files.agentRules().map((rule) => rule.id)).toEqual(["b.1"]);
  });

  it("converts every tool input the way the daemon does", () => {
    const { tools } = harness();
    expect(tools.size).toBe(7);
    for (const tool of tools.values()) {
      // Plugin process → JSON Schema (input side) → daemon-side Zod.
      const json = z.toJSONSchema(tool.input as never, { io: "input" });
      expect(() => z.fromJSONSchema(json as never), tool.name).not.toThrow();
    }
  });
});
