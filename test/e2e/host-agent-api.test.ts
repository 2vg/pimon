// SDK 1.2 agent API on the Pi host: delete (also of a running agent, gone after a restart),
// unarchive, label patches, and send() returning the turn id that `turn.started` then carries.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../../sdk/plugin.ts";
import { call, createHarness, say, type View } from "../support/core-harness.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop().catch(() => undefined);
    h.cleanup();
  }
});

async function harness(options: Partial<Parameters<typeof createHarness>[0]> = {}): Promise<Harness> {
  const h = await createHarness({ brains: { tools: toolBrain }, ...options });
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

const toolBrain = (view: View) => {
  const order = view.pending.map((t) => /^TOOL (\w+) (.*)$/s.exec(t.trim())).find(Boolean);
  if (order) return call(order[1]!, JSON.parse(order[2]!));
  return say(view.last.role === "toolResult" ? "OK" : "idle");
};

const agentFiles = (h: Harness) => readdirSync(path.join(h.root, "host", "state", "agents")).sort();

describe("agents.delete", { timeout: 20000 }, () => {
  it("removes an idle agent's record, file and session file, emits deleted, and reports unknown ids", async () => {
    const h = await harness();
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    await h.agents.send(agent.id, "hello");
    await h.host.settle();
    const sessionFile = h.agents.get(agent.id)!.sessionFile!;
    expect(existsSync(sessionFile)).toBe(true);
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    const bus: string[] = [];
    h.events.bus.subscribe("agent/#", (event) => bus.push(event.topic));

    expect(await h.agents.delete(agent.id)).toEqual({ deleted: true });
    expect(h.agents.get(agent.id)).toBeNull();
    expect(h.agents.list({ includeArchived: true })).toEqual([]);
    expect(agentFiles(h)).toEqual([]);
    expect(existsSync(sessionFile)).toBe(false);
    expect(events).toContainEqual({ type: "deleted", agentId: agent.id });
    await h.host.settle();
    expect(bus).toContain("agent/deleted");
    expect(await h.agents.delete(agent.id)).toEqual({ deleted: false });
  });

  it("deletes an archived agent too", async () => {
    const h = await harness();
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    await h.agents.archive(agent.id);
    expect(await h.agents.delete(agent.id)).toEqual({ deleted: true });
    expect(h.agents.list({ includeArchived: true })).toEqual([]);
  });

  it("stops a running agent, and it stays gone after a restart", async () => {
    const first = await harness();
    const parent = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    const child = await first.agents.create({ model: "faux/tools", cwd: first.repo, parentId: parent.id });
    writeFileSync(path.join(first.repo, "notes.txt"), "notes");
    await first.agents.send(child.id, `TOOL read ${JSON.stringify({ path: "notes.txt" })}`);
    await waitFor(() => first.host.agents.get(child.id)!.pendingPermissions[0]);
    expect(first.agents.get(child.id)!.status).toBe("running");

    expect(await first.agents.delete(child.id)).toEqual({ deleted: true });
    await first.host.settle();
    expect(first.agents.get(child.id)).toBeNull();
    expect(agentFiles(first)).toEqual([`${parent.id}.json`]);
    await first.stop();

    const second = await harness({ root: first.root });
    expect(second.agents.get(child.id)).toBeNull();
    expect(second.agents.list({ includeArchived: true }).map((a) => a.id)).toEqual([parent.id]);
  });
});

describe("agents.delete races", { timeout: 20000 }, () => {
  it("a send arriving mid-delete reopens nothing, and shutdown still works", async () => {
    const h = await harness();
    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const child = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: parent.id });
    writeFileSync(path.join(h.repo, "notes.txt"), "notes");
    await h.agents.send(child.id, `TOOL read ${JSON.stringify({ path: "notes.txt" })}`);
    await waitFor(() => h.host.agents.get(child.id)!.pendingPermissions[0]);
    const liveBefore = h.host.liveCount();
    const deleting = h.agents.delete(child.id);
    const sending = h.agents.send(child.id, "late");
    expect(await deleting).toEqual({ deleted: true });
    await expect(sending).rejects.toThrow("not found");
    await h.host.settle();
    // The parent's session stays; the child's is gone and was not reopened by the late send.
    expect(h.host.liveCount()).toBe(liveBefore - 1);
    await expect(h.host.shutdown()).resolves.toBeUndefined();
  });

  it("emits nothing for the agent after deleted, also when it was waiting for a turn slot", async () => {
    const h = await harness({ hostOptions: { maxRunningTurns: 1 } });
    const holder = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    const waiter = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => {
      if (event.agentId === waiter.id) events.push(event);
    });
    await h.agents.send(holder.id, "one");
    await h.agents.send(waiter.id, "two");
    await h.agents.delete(waiter.id);
    await h.host.settle();
    const at = events.findIndex((e) => e.type === "deleted");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(events.slice(at + 1)).toEqual([]);
  });
});

describe("agents.delete during a session open", { timeout: 20000 }, () => {
  it("disposes the session that finishes opening after the delete (no zombie live session)", async () => {
    const h = await harness();
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let gated = false;
    h.host.addHook("agent.open.before", async () => {
      if (gated) await gate;
    });
    gated = true;
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => {
      if (event.agentId === agent.id) events.push(event);
    });
    const reloading = h.agents.reload(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await h.agents.delete(agent.id)).toEqual({ deleted: true });
    release();
    await expect(reloading).rejects.toThrow(/deleted while its session opened/);
    await h.host.settle();
    expect(h.host.liveCount()).toBe(0);
    // The only agent: nothing of it is left in the sessions directory.
    const sessions = path.join(h.root, "host", "sessions");
    expect(existsSync(sessions) ? readdirSync(sessions, { recursive: true }).filter((f) => String(f).endsWith(".jsonl")) : []).toEqual([]);
    const at = events.findIndex((e) => e.type === "deleted");
    expect(events.slice(at + 1)).toEqual([]);
  });
});

describe("agents.unarchive", { timeout: 20000 }, () => {
  it("clears archivedAt, emits updated, is idempotent, and the agent takes sends again", async () => {
    const h = await harness();
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    await h.agents.archive(agent.id);
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));

    const info = await h.agents.unarchive(agent.id);
    expect(info.archivedAt).toBeNull();
    expect(h.agents.list().map((a) => a.id)).toEqual([agent.id]);
    expect(events).toContainEqual({ type: "updated", agentId: agent.id });
    expect((await h.agents.unarchive(agent.id)).archivedAt).toBeNull();
    expect(events.filter((e) => e.type === "updated")).toHaveLength(1);

    await h.agents.send(agent.id, "back");
    await h.host.settle();
    expect(h.agents.get(agent.id)!.status).toBe("idle");
    await expect(h.agents.unarchive("agent-nope")).rejects.toThrow("Agent agent-nope not found");
  });
});

describe("agents.update labels", { timeout: 20000 }, () => {
  it("sets, overwrites and deletes keys, persists them, and emits updated", async () => {
    const h = await harness();
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo, labels: { a: "1", b: "2" } });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    const info = await h.agents.update(agent.id, { labels: { a: "x", b: null, c: "3" } });
    expect(info.labels).toEqual({ a: "x", c: "3" });
    expect(events).toContainEqual({ type: "updated", agentId: agent.id });
    const file = JSON.parse(readFileSync(path.join(h.root, "host", "state", "agents", `${agent.id}.json`), "utf8"));
    expect(file.record.labels).toEqual({ a: "x", c: "3" });
    await expect(h.agents.update(agent.id, { labels: { a: 1 } as never })).rejects.toThrow("labels");
    await expect(h.agents.update(agent.id, { labels: ["x"] as never })).rejects.toThrow("labels");
  });
});

describe("agents.send turnId", { timeout: 20000 }, () => {
  it("returns the turn id that turn.started carries", async () => {
    const h = await harness();
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    const started: string[] = [];
    h.agents.subscribe((event) => {
      if (event.type === "turn.started" && event.agentId === agent.id) started.push(event.turnId);
    });
    const first = await h.agents.send(agent.id, "one");
    await h.host.settle();
    const second = await h.agents.send(agent.id, "two");
    await h.host.settle();
    expect(first.turnId).toBeDefined();
    expect(started).toEqual([first.turnId, second.turnId]);
    expect(first.turnId).not.toBe(second.turnId);
  });

  it("returns the same reserved id while waiting for a turn slot", async () => {
    const h = await harness({ hostOptions: { maxRunningTurns: 1 } });
    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const child = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: parent.id });
    const other = await h.agents.create({ model: "faux/tools", cwd: h.repo });
    const started = new Map<string, string>();
    h.agents.subscribe((event) => {
      if (event.type === "turn.started") started.set(event.agentId, event.turnId);
    });
    // `other` holds the only slot; the child's two sends wait for it as one prompt.
    const busy = await h.agents.send(other.id, "one");
    const queuedA = await h.agents.send(child.id, "a");
    const queuedB = await h.agents.send(child.id, "b");
    expect(busy.turnId).toBeDefined();
    expect(queuedA.turnId).toBeDefined();
    expect(queuedB.turnId).toBe(queuedA.turnId);
    await h.host.settle();
    expect(started.get(other.id)).toBe(busy.turnId);
    expect(started.get(child.id)).toBe(queuedA.turnId);
  });
});
