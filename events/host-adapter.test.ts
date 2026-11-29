import type { HookApi } from "../sdk/plugin.ts";
import { describe, expect, it } from "vitest";
import { EventBus } from "./bus.ts";
import { RuleEngine, RuleSchema } from "./rules.ts";
import { HostAdapter } from "./host-adapter.ts";

type Hook = (payload: unknown) => Promise<void>;

function harness() {
  const hooks = new Map<string, Hook>();
  const hookApi = {
    on: (name: string, handler: Hook) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  } as unknown as HookApi;
  const sent: Array<{ agentId: string; text: string; behavior: unknown }> = [];
  const archived = new Set<string>();
  let failing = false;
  const agents = {
    get: (agentId: string) => ({ archivedAt: archived.has(agentId) ? "2026-11-25" : null }) as never,
    send: async (agentId: string, text: string, options: { behavior?: unknown } = {}) => {
      if (failing) throw new Error("send failed");
      sent.push({ agentId, text, behavior: options.behavior });
      return {};
    },
  };
  const bus = new EventBus({ load: () => ({}), save: () => {} });
  const adapter = new HostAdapter(bus, agents);
  adapter.register(hookApi);
  const engine = new RuleEngine(bus, adapter);
  const agent = (id: string, background = false) => ({
    id,
    workspaceId: "w",
    parentId: null,
    provider: "mock",
    cwd: "/tmp",
    title: id,
    background,
    labels: { team: "core" },
    metadata: {},
  });
  async function settle() {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  }
  async function turnStarts(id: string) {
    await hooks.get("agent.turn.before")!({ agent: agent(id), turnId: "t" });
    await settle();
  }
  async function turnEnds(id: string, background = false) {
    await hooks.get("agent.turn.after")!(
      { agent: agent(id, background), turnId: "t", outcome: { kind: "completed" } },
    );
    // Rule actions run on the next ticks.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  }
  return {
    bus,
    engine,
    adapter,
    hook: (name: string, id: string) => hooks.get(name)!({ agent: agent(id), archivedAt: "t" }),
    sent,
    archived,
    turnStarts,
    turnEnds,
    failSends: (fail: boolean) => (failing = fail),
  };
}

describe("HostAdapter with rules", () => {
  it("does not loop when a rule on any turn wakes an agent", async () => {
    const { engine, sent, turnEnds } = harness();
    engine.load([
      RuleSchema.parse({
        id: "relay",
        on: "agent/turn/completed",
        when: { "payload.agentId": { not: "b" } },
        do: [{ type: "agent.send", agentId: "b", prompt: "{{ payload.title }} finished" }],
      }),
      RuleSchema.parse({
        id: "echo",
        on: "agent/turn/completed",
        do: [{ type: "agent.send", agentId: "b", prompt: "again" }],
      }),
    ]);
    await turnEnds("a");
    expect(sent.map(({ text }) => text.split("\n")[0])).toEqual(["a finished", "again"]);
    // b's reply carries wokenBy: neither rule fires on the turn it caused.
    await turnEnds("b");
    expect(sent).toHaveLength(2);
  });

  it("steers by default and skips background agents", async () => {
    const { engine, sent, turnEnds } = harness();
    engine.load([
      RuleSchema.parse({
        id: "relay",
        on: "agent/turn/completed",
        do: [{ type: "agent.send", agentId: "b", prompt: "x" }],
      }),
    ]);
    await turnEnds("helper", true);
    expect(sent).toHaveLength(0);
    await turnEnds("a");
    expect(sent[0]?.behavior).toBe("steer");
  });

  it("does not wake an archived agent", async () => {
    const { bus, engine, sent, archived, turnEnds } = harness();
    archived.add("b");
    const failures: unknown[] = [];
    bus.subscribe("bus/rule/failed", (event) => failures.push(event.payload));
    engine.load([
      RuleSchema.parse({
        id: "relay",
        on: "agent/turn/completed",
        do: [{ type: "agent.send", agentId: "b", prompt: "x" }],
      }),
    ]);
    await turnEnds("a");
    expect(sent).toHaveLength(0);
    expect(failures).toEqual([
      expect.objectContaining({ ruleId: "relay", message: "Agent b is archived" }),
    ]);
  });

  it("does not loop on a turn/started rule either", async () => {
    const { engine, sent, turnStarts } = harness();
    engine.load([
      RuleSchema.parse({
        id: "on-start",
        on: "agent/turn/started",
        do: [{ type: "agent.send", agentId: "b", prompt: "someone started" }],
      }),
    ]);
    await turnStarts("a");
    await turnStarts("b");
    expect(sent).toHaveLength(1);
  });

  it("keeps a busy target's stamp through the running turn and the next one", async () => {
    const { bus, engine, sent, turnStarts, turnEnds } = harness();
    const stamps: unknown[] = [];
    bus.subscribe("agent/turn/completed", (event) => {
      const payload = event.payload as { agentId: string; wokenBy?: string };
      if (payload.agentId === "b") stamps.push(payload.wokenBy ?? null);
    });
    engine.load([
      RuleSchema.parse({
        id: "relay",
        on: "agent/turn/completed",
        when: { "payload.agentId": "a" },
        do: [{ type: "agent.send", agentId: "b", prompt: "x" }],
      }),
    ]);
    await turnStarts("b");
    await turnEnds("a");
    expect(sent).toHaveLength(1);
    await turnEnds("b");
    await turnStarts("b");
    await turnEnds("b");
    await turnStarts("b");
    await turnEnds("b");
    expect(stamps).toEqual(["relay", "relay", null]);
  });

  it("forgets a woken agent's stamp and open turn once it is archived or deleted", async () => {
    const { adapter, engine, turnStarts, turnEnds, hook } = harness();
    engine.load([
      RuleSchema.parse({
        id: "relay",
        on: "agent/turn/completed",
        when: { "payload.agentId": "a" },
        do: [{ type: "agent.send", agentId: "b", prompt: "x" }],
      }),
    ]);
    await turnEnds("a");
    expect(adapter.ancestry("b")?.wokenBy).toBe("relay");
    await hook("agent.archive.after", "b");
    expect(adapter.ancestry("b")).toBeNull();
    await turnEnds("a");
    expect(adapter.ancestry("b")?.wokenBy).toBe("relay");
    await turnStarts("b");
    await hook("agent.delete.after", "b");
    expect(adapter.ancestry("b")).toBeNull();
  });

  it("does not stamp the next turn after a failed send", async () => {
    const { bus, engine, turnEnds, failSends } = harness();
    const stamps: unknown[] = [];
    bus.subscribe("agent/turn/completed", (event) => {
      const payload = event.payload as { agentId: string; wokenBy?: string };
      if (payload.agentId === "b") stamps.push(payload.wokenBy ?? null);
    });
    engine.load([
      RuleSchema.parse({
        id: "relay",
        on: "agent/turn/completed",
        when: { "payload.agentId": "a" },
        do: [{ type: "agent.send", agentId: "b", prompt: "x" }],
      }),
    ]);
    failSends(true);
    await turnEnds("a");
    await turnEnds("b");
    expect(stamps).toEqual([null]);
  });

  it("stops two agents that each subscribe to the other's turns after one round", async () => {
    const { engine, sent, turnEnds } = harness();
    engine.load([
      RuleSchema.parse({
        id: "x.watch",
        on: "agent/turn/completed",
        when: { "payload.agentId": { not: "x" } },
        do: [{ type: "agent.send", agentId: "x", prompt: "someone finished" }],
      }),
      RuleSchema.parse({
        id: "a.watch",
        on: "agent/turn/completed",
        when: { "payload.agentId": { not: "a" } },
        do: [{ type: "agent.send", agentId: "a", prompt: "someone finished" }],
      }),
    ]);
    await turnEnds("a"); // the person's turn: wakes x
    await turnEnds("x"); // x's woken reply: wakes a
    await turnEnds("a"); // a's woken reply: x.watch is already in its chain, so x stays asleep
    expect(sent.map(({ agentId }) => agentId)).toEqual(["x", "a"]);
  });
});

describe("HostAdapter.sendToAgent", () => {
  const cause = { id: "e", topic: "x", source: "t", trust: "internal", timestamp: 0, payload: null, hop: 0 } as const;

  it("unarchives an archived target before sending when the rule asks for it", async () => {
    const calls: string[] = [];
    let archivedAt: string | null = "2026-11-25";
    const adapter = new HostAdapter(new EventBus({ load: () => ({}), save: () => {} }), {
      get: () => ({ archivedAt }) as never,
      send: async (id: string) => {
        calls.push(`send:${id}:${archivedAt ?? "open"}`);
        return {} as never;
      },
      unarchive: async (id: string) => {
        calls.push(`unarchive:${id}`);
        archivedAt = null;
        return {} as never;
      },
    });
    await adapter.sendToAgent({ ruleId: "r", agentId: "b", text: "hi", behavior: "steer", unarchive: true, cause });
    expect(calls).toEqual(["unarchive:b", "send:b:open"]);
    // Not archived any more: no second unarchive.
    await adapter.sendToAgent({ ruleId: "r", agentId: "b", text: "hi", behavior: "steer", unarchive: true, cause });
    expect(calls.filter((call) => call.startsWith("unarchive"))).toHaveLength(1);
  });

  it("refuses an archived target it cannot unarchive", async () => {
    const adapter = new HostAdapter(new EventBus({ load: () => ({}), save: () => {} }), {
      get: () => ({ archivedAt: "t" }) as never,
      send: async () => ({}) as never,
    });
    await expect(
      adapter.sendToAgent({ ruleId: "r", agentId: "b", text: "hi", behavior: "steer", unarchive: true, cause }),
    ).rejects.toThrow("archived");
  });

  it("fails cleanly on a missing agent, with or without unarchive, and stamps no wake", async () => {
    const sent: string[] = [];
    const adapter = new HostAdapter(new EventBus({ load: () => ({}), save: () => {} }), {
      get: () => null,
      send: async (id: string) => (sent.push(id), {}) as never,
      unarchive: async () => ({}) as never,
    });
    for (const unarchive of [false, true]) {
      await expect(
        adapter.sendToAgent({ ruleId: "r", agentId: "ghost", text: "hi", behavior: "steer", unarchive, cause }),
      ).rejects.toThrow("Agent ghost not found");
    }
    expect(sent).toEqual([]);
    expect(adapter.ancestry("ghost")).toBeNull();
  });
});

describe("HostAdapter agent payload", () => {
  it("carries parentId and labels on agent events", async () => {
    const { bus, hook } = harness();
    const seen: unknown[] = [];
    bus.subscribe("agent/#", (event) => seen.push(event.payload));
    await hook("agent.create.after", "a");
    expect(seen[0]).toMatchObject({ agentId: "a", parentId: null, labels: { team: "core" } });
    expect(seen[0]).not.toHaveProperty("parentAgentId");
  });
});
