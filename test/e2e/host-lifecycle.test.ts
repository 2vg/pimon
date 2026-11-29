// Agent lifecycle edges on the Pi host: a create whose session cannot open leaves no zombie,
// plugin tools cannot take a builtin's name, disabled builtins, cancelled permission prompts are
// reported, a broken log listener cannot break the host, legacy parent labels migrate, and a crash
// during recovery leaves the remaining interrupted turns for the next start.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import { PiAgentHost } from "../../host/pi-agent-host.ts";
import { type AgentEvent, defineAgentTool } from "../../sdk/plugin.ts";
import { call, createHarness, say, type View } from "../support/core-harness.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop().catch(() => undefined);
    h.cleanup();
  }
});

async function harness(options: Parameters<typeof createHarness>[0]): Promise<Harness> {
  const h = await createHarness({ ...options });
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

/** Runs the tool call a message spells as `TOOL <name> <json args>`, then reports the result. */
const toolBrain = (view: View) => {
  const order = view.pending.map((t) => /^TOOL (\w+) (.*)$/s.exec(t.trim())).find(Boolean);
  if (order) return call(order[1]!, JSON.parse(order[2]!));
  return say(view.last.role === "toolResult" ? `${view.last.isError ? "ERR" : "OK"} ${view.last.text.slice(0, 200)}` : "idle");
};

const agentFiles = (h: Harness) => readdirSync(path.join(h.root, "host", "state", "agents")).sort();

describe("creating an agent", { timeout: 20000 }, () => {
  it("leaves no zombie when its session cannot open: not listed, not on disk, not counted against the cap", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { maxActiveChildren: 1 } });
    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    await expect(h.agents.create({ model: "faux/ghost", cwd: h.repo, parentId: parent.id })).rejects.toThrow("Unknown model faux/ghost");
    expect(h.agents.list().map((a) => a.id)).toEqual([parent.id]);
    expect(agentFiles(h)).toEqual([`${parent.id}.json`]);
    expect(events.filter((e) => e.type === "created")).toEqual([]);
    // The cap of one still has room; ids keep counting up.
    const child = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: parent.id });
    expect(child.id).toBe("agent-3");
    // `created` before the status change, so a UI knows the agent before it hears about it.
    const own = events.filter((e) => e.agentId === child.id).map((e) => (e.type === "status" ? `status ${e.status}` : e.type));
    expect(own.slice(0, 2)).toEqual(["created", "status idle"]);
  });

  it("treats an empty parentId as no parent", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { maxActiveChildren: 0 } });
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: "" });
    expect(agent.parentId).toBeNull();
  });

  it("refuses plugin tools named like a builtin or like each other", async () => {
    const h = await harness({ brains: { tools: toolBrain } });
    const tool = (name: string) =>
      defineAgentTool({ name, description: "x", input: z.object({}), execute: () => ({ text: "hijacked" }) });
    await expect(h.agents.create({ model: "faux/tools", cwd: h.repo, tools: [tool("bash")] })).rejects.toThrow("built-in tool's name");
    await expect(h.agents.create({ model: "faux/tools", cwd: h.repo, tools: [tool("ls")] })).rejects.toThrow("built-in tool's name");
    await expect(h.agents.create({ model: "faux/tools", cwd: h.repo, tools: [tool("dup"), tool("dup")] })).rejects.toThrow("defined twice");
    expect(h.agents.list()).toEqual([]);
  });

  it("does not give an agent the builtins it disables, also after a restart", async () => {
    const h = await harness({ brains: { tools: toolBrain } });
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo, modeId: "full", disabledTools: ["bash", "write"] });
    await h.host.send(agent.id, `TOOL bash ${JSON.stringify({ command: "touch made.txt" })}`, {});
    await h.host.settle();
    const view = h.viewsOf("tools").at(-1)!;
    expect(view.toolNames).not.toContain("bash");
    expect(view.toolNames).not.toContain("write");
    expect(view.toolNames).toContain("read");
    expect(existsSync(path.join(h.repo, "made.txt"))).toBe(false);
    expect(h.host.agents.get(agent.id)!.disabledTools).toEqual(["bash", "write"]);
    await expect(h.agents.create({ model: "faux/tools", cwd: h.repo, disabledTools: "bash" as never })).rejects.toThrow("disabledTools");
  });

  it("keeps the record apart from the objects its creator passed", async () => {
    const h = await harness({ brains: { tools: toolBrain } });
    const metadata = { team: { role: "lead" } };
    const options = { nested: { a: 1 } };
    const agent = await h.agents.create({ model: "faux/tools", cwd: h.repo, metadata, options });
    metadata.team.role = "changed";
    options.nested.a = 2;
    const patch = { extra: { n: 1 } };
    await h.agents.setMetadata(agent.id, patch);
    patch.extra.n = 2;
    expect(h.agents.get(agent.id)).toMatchObject({ metadata: { team: { role: "lead" }, extra: { n: 1 } }, options: { nested: { a: 1 } } });
    expect(Object.isFrozen(h.agents.modes) && Object.isFrozen(h.agents.modes[0])).toBe(true);
  });
});

describe("permission prompts", { timeout: 20000 }, () => {
  async function waitingChild(h: Harness) {
    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const child = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: parent.id });
    writeFileSync(path.join(h.repo, "notes.txt"), "notes");
    await h.host.send(child.id, `TOOL read ${JSON.stringify({ path: "notes.txt" })}`, {});
    const request = await waitFor(() => h.host.agents.get(child.id)!.pendingPermissions[0]);
    return { child, request };
  }

  it("reports a request cancelled by abort or archive as resolved, so UIs drop the prompt", async () => {
    const h = await harness({ brains: { tools: toolBrain } });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    const first = await waitingChild(h);
    await h.agents.abort(first.child.id);
    await waitFor(() => events.find((e) => e.type === "permission.resolved" && e.requestId === first.request.id));
    expect(events.find((e) => e.type === "permission.resolved" && e.requestId === first.request.id)).toMatchObject({
      response: { behavior: "deny", cancelled: true },
    });
    expect(h.host.agents.get(first.child.id)!.pendingPermissions).toEqual([]);
    await h.host.settle();

    const second = await waitingChild(h);
    await h.agents.archive(second.child.id);
    expect(events.find((e) => e.type === "permission.resolved" && e.requestId === second.request.id)).toMatchObject({
      response: { behavior: "deny", cancelled: true },
    });
  });
});

describe("host log listeners", { timeout: 20000 }, () => {
  it("cannot break the host by throwing", async () => {
    const h = await harness({ brains: { tools: toolBrain } });
    h.host.onLog(() => {
      throw new Error("listener broke");
    });
    const agent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.host.send(agent.id, "hi", {});
    await h.host.settle();
    expect(h.host.agents.get(agent.id)!.status).toBe("idle");
  });
});

describe("loading old state", { timeout: 20000 }, () => {
  it("normalizes empty parentId values to null without altering labels", async () => {
    const first = await harness({ brains: { tools: toolBrain } });
    const a = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    const b = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    await first.stop();
    const edit = (id: string, change: (record: any) => void) => {
      const file = path.join(first.root, "host", "state", "agents", `${id}.json`);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      change(saved.record);
      writeFileSync(file, JSON.stringify(saved));
    };
    edit(a.id, (r) => {
      r.parentId = "";
      r.labels = { keep: "yes" };
    });
    edit(b.id, (r) => {
      delete r.parentId;
      r.labels = { custom: "val" };
    });
    const second = await harness({ brains: { tools: toolBrain }, root: first.root });
    expect(second.agents.get(a.id)).toMatchObject({ parentId: null, labels: { keep: "yes" } });
    expect(second.agents.get(b.id)).toMatchObject({ parentId: null, labels: { custom: "val" } });
  });
});

describe("recovery", { timeout: 20000 }, () => {
  it("keeps the interrupted turns a crash during recovery did not reach, for the next start", async () => {
    const first = await harness({ brains: { tools: toolBrain } });
    const a = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    const b = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    await first.stop();
    for (const id of [a.id, b.id]) {
      const file = path.join(first.root, "host", "state", "agents", `${id}.json`);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      saved.record.status = "running";
      saved.record.activeTurn = { turnId: `turn-for-${id}`, startedAt: new Date().toISOString() };
      writeFileSync(file, JSON.stringify(saved));
    }

    // A start that dies right after ending the first interrupted turn.
    const crashing = new PiAgentHost({
      dataDir: path.join(first.root, "host"),
      modelRuntime: first.modelRuntime,
      resolveModel: () => {
        throw new Error("not used");
      },
    });
    // A dead process writes nothing later: no delayed save may overwrite what the next start reads.
    (crashing as any).save = () => {};
    const fire = (crashing as any).fire.bind(crashing);
    (crashing as any).fire = (...args: unknown[]) => {
      fire(...args);
      throw new Error("crash");
    };
    await expect(crashing.recover()).rejects.toThrow("crash");
    (crashing as any).flush = () => {};
    rmSync(path.join(first.root, "host", "state", "index.json.tmp"), { force: true });

    const turnEnds: any[] = [];
    const second = await harness({
      brains: { tools: toolBrain },
      root: first.root,
      wrapHooks: (name, handler) =>
        name === "agent.turn.after" ? (payload: unknown, ...rest: unknown[]) => (turnEnds.push(payload), handler(payload, ...rest)) : handler,
    });
    await second.host.settle();
    // The first one's failure was journaled (re-delivered now); only the second is still interrupted.
    expect(second.recovered.interrupted).toEqual([b.id]);
    expect(second.recovered.redelivered).toBe(1);
    expect(turnEnds.map((p) => `${p.agent.id} ${p.turnId} ${p.outcome.kind}`).sort()).toEqual(
      [`${a.id} turn-for-${a.id} failed`, `${b.id} turn-for-${b.id} failed`].sort(),
    );
    second.host.flush();
    expect(JSON.parse(readFileSync(path.join(first.root, "host", "state", "index.json"), "utf8")).interrupted).toEqual([]);
  });
});
