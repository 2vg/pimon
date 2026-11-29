import { describe, expect, it } from "vitest";
import { EventBus } from "./bus.ts";
import { type AgentSendRequest, RuleEngine, RuleSchema, renderTemplate } from "./rules.ts";

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

function setup(trust: "agent" | "external") {
  const bus = new EventBus({ load: () => ({}), save: () => {} });
  const sends: AgentSendRequest[] = [];
  const engine = new RuleEngine(bus, { sendToAgent: async (request) => void sends.push(request) });
  return { bus, sends, engine, trust };
}

describe("rule engine reports", () => {
  it.each(["agent", "external"] as const)("does not launder a %s event into an internal report", async (trust) => {
    const { bus, engine } = setup(trust);
    const reports: Array<{ topic: string; trust: string }> = [];
    bus.subscribe("bus/rule/#", (event) => reports.push({ topic: event.topic, trust: event.trust }));
    engine.load([
      RuleSchema.parse({
        id: "r",
        on: "x",
        maxPerHour: 1,
        do: [{ type: "publish", topic: "y/{{ payload.t }}" }],
      }),
    ]);
    bus.publish({ topic: "x", source: "t", trust, payload: { t: "z" } }); // fails: templated topic
    bus.publish({ topic: "x", source: "t", trust, payload: { t: "z" } }); // suppressed: maxPerHour
    await settle();
    expect(reports.map((r) => r.topic).sort()).toEqual(["bus/rule/failed", "bus/rule/suppressed"]);
    expect(reports.every((r) => r.trust === trust)).toBe(true);
  });
});

describe("templates", () => {
  const event = (payload: unknown) =>
    new EventBus({ load: () => ({}), save: () => {} }).publish({ topic: "x", source: "t", payload: payload as never });

  it("clips an oversized value", () => {
    const out = renderTemplate("{{ payload.big }}", event({ big: "a".repeat(5_000) }));
    expect(out).toBe(`${"a".repeat(2_000)}…[truncated]`);
  });

  it("does not read inherited properties", () => {
    expect(renderTemplate("[{{ payload.__proto__ }}][{{ payload.constructor }}]", event({}))).toBe("[][]");
  });
});

describe("rule validation and pruning", () => {
  it("rejects invalid topic patterns in `on`", () => {
    const valid = (on: string) => RuleSchema.safeParse({ id: "r", on, do: [{ type: "publish", topic: "y" }] }).success;
    expect(valid("agent/+/done")).toBe(true);
    expect(valid("agent/#")).toBe(true);
    expect(valid("agent/#/done")).toBe(false);
    expect(valid("agent/*/done")).toBe(false);
    expect(valid("agent/a+/done")).toBe(false);
    expect(valid("agent//done")).toBe(false);
  });

  it("forgets the throttle of a rule that was removed", async () => {
    const { bus, sends, engine } = setup("agent");
    const rule = RuleSchema.parse({ id: "r", on: "x", throttleMs: 60_000, do: [{ type: "agent.send", agentId: "a", prompt: "p" }] });
    engine.load([rule]);
    bus.publish({ topic: "x", source: "t" });
    await settle();
    engine.load([]);
    engine.load([rule]);
    bus.publish({ topic: "x", source: "t" });
    await settle();
    expect(sends).toHaveLength(2);
  });
});
