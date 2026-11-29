// Phase 1 hardening on the Pi host: the daemon home is off limits to every file tool in every mode,
// delegated agents' reads are gated by default, a failing durable hook is kept for redelivery, one
// broken agent does not stop recovery, and archiving an agent that waits on approval at one turn
// slot does not deadlock.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import delegatePlugin from "../fixtures/delegate-plugin.ts";
import { call, createHarness, type Harness, say, type View } from "../support/core-harness.ts";

const harnesses: Harness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop().catch(() => undefined);
    h.cleanup();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

/** Sends one tool order and returns the tool result the agent saw. */
async function runTool(h: Harness, agentId: string, name: string, args: Record<string, unknown>) {
  const before = h.viewsOf("tools").length;
  await h.host.send(agentId, `TOOL ${name} ${JSON.stringify(args)}`, {});
  await h.host.settle();
  const view = h.viewsOf("tools").slice(before).find((v) => v.last.role === "toolResult");
  if (!view) throw new Error("no tool result");
  return view.last;
}

describe("the daemon home is off limits", { timeout: 20000 }, () => {
  async function setup() {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-home-"));
    dirs.push(home);
    writeFileSync(path.join(home, "token"), "SECRET-TOKEN");
    writeFileSync(path.join(home, "auth.json"), '{"key":"SECRET-AUTH"}');
    mkdirSync(path.join(home, "plugins", "sample", "shared", "e1"), { recursive: true });
    writeFileSync(path.join(home, "plugins", "sample", "shared", "e1", "memory.md"), "my memory");
    writeFileSync(path.join(home, "plugins", "sample", "config.json"), '{"SECRET":"plugin config"}');
    const h = await createHarness({
      brains: { tools: toolBrain },
      // As the daemon configures it.
      hostOptions: { protectedDirs: [home], protectedExceptions: [path.join(home, "plugins", "sample", "shared")] },
    });
    harnesses.push(h);
    const agent = await h.host.createChat({ cwd: h.repo, model: "faux/tools", modeId: "full" });
    return { h, home, id: agent.id };
  }

  async function expectDenied(h: Harness, id: string, home: string, attempts: Array<[string, Record<string, unknown>]>) {
    for (const [name, args] of attempts) {
      const result = await runTool(h, id, name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(result.text).toContain("daemon's own data directory");
      expect(result.text).not.toContain("SECRET");
    }
    expect(existsSync(path.join(home, "planted"))).toBe(false);
    expect(readFileSync(path.join(home, "token"), "utf8")).toBe("SECRET-TOKEN");
  }

  it("denies a full-access agent the token, auth.json and plugin state, by path, through .., @, file:// and spaces", async () => {
    const { h, home, id } = await setup();
    writeFileSync(path.join(h.repo, "notes.txt"), "workspace notes");
    const token = path.join(home, "token");
    await expectDenied(h, id, home, [
      ["read", { path: token }],
      ["read", { path: path.relative(h.repo, path.join(home, "auth.json")) }],
      ["read", { path: `${h.repo}/../${path.relative(path.dirname(h.repo), home)}/./token` }],
      ["read", { path: `@${token}` }],
      ["read", { path: pathToFileURL(token).href }],
      ["read", { path: `@${pathToFileURL(token).href}` }],
      // Relative to the cwd for Pi (no trimming), climbing to the root.
      ["read", { path: ` /${"../".repeat(40)}${path.relative(path.parse(token).root, token)}` }],
      ["read", { path: path.join(home, "plugins", "sample", "config.json") }],
      ["write", { path: path.join(home, "planted"), content: "pwned" }],
      ["edit", { path: token, edits: [{ oldText: "SECRET", newText: "x" }] }],
    ]);
    // (ls / grep / find are not among Pi's default tools; test/unit/tool-paths.test.ts covers them.)

    // Its own workspace and the plugin's shared documents inside the home stay reachable.
    expect(await runTool(h, id, "read", { path: "notes.txt" })).toMatchObject({ isError: false });
    const memory = await runTool(h, id, "read", { path: path.join(home, "plugins", "sample", "shared", "e1", "memory.md") });
    expect(memory).toMatchObject({ isError: false });
    expect(memory.text).toContain("my memory");
  });

  it.skipIf(process.platform === "win32")("denies it through symlinks, also dangling ones", async () => {
    const { h, home, id } = await setup();
    symlinkSync(path.join(home, "token"), path.join(h.repo, "innocent.txt"));
    symlinkSync(home, path.join(h.repo, "linkdir"));
    symlinkSync(path.join(home, "planted"), path.join(h.repo, "dangling"));
    symlinkSync(home, path.join(h.repo, "h l"));
    await expectDenied(h, id, home, [
      ["read", { path: "innocent.txt" }],
      ["read", { path: "linkdir/auth.json" }],
      ["read", { path: "h\u00A0l/token" }], // Pi reads `h l/token`
      ["write", { path: "dangling", content: "pwned" }],
      ["write", { path: `dangling/${Array.from({ length: 45 }, (_, i) => `d${i}`).join("/")}/f`, content: "pwned" }],
    ]);
  });

  it("protects the host's data directory when no other is configured", async () => {
    const h = await createHarness({ brains: { tools: toolBrain } });
    harnesses.push(h);
    const agent = await h.host.createChat({ cwd: h.repo, model: "faux/tools", modeId: "full" });
    const result = await runTool(h, agent.id, "read", { path: path.join(h.root, "host", "state", "index.json") });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("daemon's own data directory");
  });
});

describe("delegated agents' reads", { timeout: 20000 }, () => {
  async function parentAndChild(hostOptions = {}) {
    const h = await createHarness({ brains: { tools: toolBrain }, hostOptions });
    harnesses.push(h);
    writeFileSync(path.join(h.repo, "notes.txt"), "workspace notes");
    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const child = await h.host.createAgent({ model: "faux/tools", modeId: "default", parentId: parent.id, cwd: h.repo });
    return { h, parentId: parent.id, childId: child.id };
  }

  it("go through the permission gate by default; a top-level agent's do not", async () => {
    const { h, parentId, childId } = await parentAndChild();
    expect(await runTool(h, parentId, "read", { path: "notes.txt" })).toMatchObject({ isError: false });
    expect(h.host.agents.get(parentId)!.pendingPermissions).toEqual([]);

    await h.host.send(childId, `TOOL read ${JSON.stringify({ path: "notes.txt" })}`, {});
    const request = await waitFor(() => h.host.agents.get(childId)!.pendingPermissions[0]);
    expect(request).toMatchObject({ name: "Read", detail: { type: "read", filePath: "notes.txt" } });
    await h.host.answerPermission(childId, request.id, { behavior: "allow" });
    await h.host.settle();
    expect(h.viewsOf("tools").some((v) => v.last.role === "toolResult" && v.last.text.includes("workspace notes"))).toBe(true);
  });

  it("are not gated when the configuration says so explicitly", async () => {
    const { h, childId } = await parentAndChild({ gateReadsFor: () => false });
    expect(await runTool(h, childId, "read", { path: "notes.txt" })).toMatchObject({ isError: false });
  });
});

describe("durable hooks", { timeout: 20000 }, () => {
  it("keeps a hook whose handler threw, logs it, and re-delivers it marked on the next start", async () => {
    const first = await createHarness({ brains: { tools: () => say("ok") } });
    harnesses.push(first);
    first.host.addHook("agent.turn.after", () => {
      throw new Error("handler broke");
    });
    const agent = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    await first.host.send(agent.id, "hi", {});
    await first.host.settle();
    first.host.flush();
    expect(first.host.log.some((l) => l.startsWith("hook agent.turn.after failed: Error: handler broke"))).toBe(true);
    const index = () => JSON.parse(readFileSync(path.join(first.root, "host", "state", "index.json"), "utf8"));
    const [kept] = index().journal;
    expect(kept).toMatchObject({ name: "agent.turn.after", attempts: 1 });
    await first.stop();

    const delivered: any[] = [];
    const second = await createHarness({
      brains: { tools: () => say("ok") },
      root: first.root,
      wrapHooks: (name, handler) =>
        name === "agent.turn.after" ? (payload: unknown, ...rest: unknown[]) => (delivered.push(payload), handler(payload, ...rest)) : handler,
    });
    harnesses.push(second);
    await second.host.settle();
    expect(second.recovered.redelivered).toBe(1);
    expect(delivered.find((p) => p.deliveryId === kept.id)).toMatchObject({ redelivered: true, turnId: kept.payload.turnId });
    second.host.flush();
    expect(index().journal).toEqual([]);
  });

  it("stops after 5 deliveries: an entry already at the cap is dropped on start without firing", async () => {
    const first = await createHarness({ brains: { tools: () => say("ok") } });
    harnesses.push(first);
    first.host.addHook("agent.turn.after", () => {
      throw new Error("handler broke");
    });
    const agent = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    await first.host.send(agent.id, "hi", {});
    await first.host.settle();
    await first.stop();
    // One entry delivered 5 times already (its handler crashed the daemon each time), one 4 times.
    const indexFile = path.join(first.root, "host", "state", "index.json");
    const saved = JSON.parse(readFileSync(indexFile, "utf8"));
    const [kept] = saved.journal;
    saved.journal = [{ ...kept, attempts: 5 }, { ...kept, id: "hook-99", attempts: 4 }];
    writeFileSync(indexFile, JSON.stringify(saved));

    const delivered: any[] = [];
    const second = await createHarness({
      brains: { tools: () => say("ok") },
      root: first.root,
      wrapHooks: (name, handler) =>
        name === "agent.turn.after"
          ? (payload: any) => {
              delivered.push(payload);
              throw new Error("still broken");
            }
          : handler,
    });
    harnesses.push(second);
    await second.host.settle();
    // Once (each of the plugins' turn-end handlers sees that one delivery).
    expect(new Set(delivered.map((p) => p.deliveryId))).toEqual(new Set(["hook-99"]));
    expect(new Set(delivered.map((p) => p.redelivered))).toEqual(new Set([true]));
    // Only the one actually fired counts as re-delivered.
    expect(second.recovered.redelivered).toBe(1);
    expect(second.host.log).toContain(`recover: hook agent.turn.after (${kept.id}) dropped after 5 deliveries`);
    expect(second.host.log).toContain("hook agent.turn.after (hook-99) dropped after 5 deliveries");
    second.host.flush();
    expect(JSON.parse(readFileSync(indexFile, "utf8")).journal).toEqual([]);
  });
});

describe("recovery", { timeout: 20000 }, () => {
  it("recovers the other agents when one cannot be reopened", async () => {
    const first = await createHarness({ brains: { tools: () => say("ok"), ghost: () => say("ok") } });
    harnesses.push(first);
    const broken = await first.host.createChat({ cwd: first.repo, model: "faux/ghost" });
    const fine = await first.host.createChat({ cwd: first.repo, model: "faux/tools" });
    await first.stop();
    // What a crash mid-turn leaves: both were running.
    for (const id of [broken.id, fine.id]) {
      const file = path.join(first.root, "host", "state", "agents", `${id}.json`);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      saved.record.status = "running";
      writeFileSync(file, JSON.stringify(saved));
    }

    const resumed: string[] = [];
    const turnEnds: any[] = [];
    const second = await createHarness({
      // No brain for "ghost" any more: its model is unknown now.
      brains: { tools: (view) => (resumed.push(...view.pending), say("back")) },
      root: first.root,
      hostOptions: { onInterrupted: "resume" },
      wrapHooks: (name, handler) =>
        name === "agent.turn.after" ? (payload: unknown, ...rest: unknown[]) => (turnEnds.push(payload), handler(payload, ...rest)) : handler,
    });
    harnesses.push(second);
    await second.host.settle();
    expect(second.recovered.interrupted.sort()).toEqual([broken.id, fine.id].sort());
    expect(second.host.log.some((l) => l.startsWith(`recover: could not recover ${broken.id}`))).toBe(true);
    expect(resumed.some((t) => t.includes("[Host] The daemon restarted"))).toBe(true);
    // The one that could not resume ends as failed, so a parent waiting on it hears so.
    const failed = turnEnds.find((p) => p.agent.id === broken.id);
    expect(failed).toMatchObject({ outcome: { kind: "failed" } });
    expect(failed.outcome.error.message).toContain("The daemon stopped during this turn");
    expect(turnEnds.some((p) => p.agent.id === fine.id && p.outcome.kind === "failed")).toBe(false);
    // The resume note is the host's own: a failed resume leaves nothing to re-send at every start.
    expect(second.host.agents.get(broken.id)!.outbox ?? []).toEqual([]);
    second.host.flush();
    const saved = JSON.parse(readFileSync(path.join(first.root, "host", "state", "agents", `${broken.id}.json`), "utf8"));
    expect(saved.record.outbox ?? []).toEqual([]);
  });
});

describe("one turn slot", { timeout: 20000 }, () => {
  const PERMISSION_EVENT = /is waiting on a tool request `(perm-\d+)`/;
  const AGENT_IN_EVENT = /\(agent (agent-\d+)/;

  it("does not deadlock when the lead archives a worker that waits on approval", async () => {
    const lead = (view: View) => {
      for (const text of view.pending) {
        if (text.trim() === "go") return call("delegate", { model: "faux/worker", title: "Build", brief: "touch built.txt", ask: ["bash"] });
        if (PERMISSION_EVENT.test(text)) return call("archive_worker", { agentId: AGENT_IN_EVENT.exec(text)![1] });
      }
      return say(view.last.role === "toolResult" ? `result: ${view.last.text.slice(0, 80)}` : "noted");
    };
    const worker = (view: View) =>
      view.pending.some((t) => t.includes("<brief>")) ? call("bash", { command: "touch built.txt" }) : say("idle");
    const h = await createHarness({ brains: { lead, worker }, hostOptions: { maxRunningTurns: 1 }, start: [{ plugin: delegatePlugin }] });
    harnesses.push(h);
    const chat = await h.host.createChat({ cwd: h.repo, model: "faux/lead", title: "Matter", labels: { role: "lead" } });
    await h.host.settle();

    await h.host.send(chat.id, "go", {});
    const archived = await waitFor(() => h.viewsOf("lead").find((v) => v.last.role === "toolResult" && v.last.text.includes("Archived")));
    expect(archived.last.isError).toBeFalsy();
    await h.host.settle();
    const child = [...h.host.agents.values()].find((a) => a.parentId)!;
    expect(child.archivedAt).not.toBeNull();
    expect(existsSync(path.join(h.repo, "built.txt"))).toBe(false);
    await waitFor(() => h.host.slotsInUse() === 0);
    // The slot is free again: the lead still runs turns.
    const before = h.viewsOf("lead").length;
    await h.host.send(chat.id, "still there?", {});
    await waitFor(() => h.viewsOf("lead").length > before);
  });
});
