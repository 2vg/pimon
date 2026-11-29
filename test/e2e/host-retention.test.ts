// Host persistence and housekeeping: a flush writes only the agents (and the index) that changed,
// archived agents past the retention are dropped unless something still refers to them, and an
// unanswered permission request can time out as denied.
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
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

const toolBrain = (view: View) => {
  const order = view.pending.map((t) => /^TOOL (\w+) (.*)$/s.exec(t.trim())).find(Boolean);
  if (order) return call(order[1]!, JSON.parse(order[2]!));
  return say(view.last.role === "toolResult" ? `${view.last.isError ? "ERR" : "OK"} ${view.last.text.slice(0, 200)}` : "idle");
};

const stateFile = (h: Harness, name: string) => path.join(h.root, "host", "state", name);
/** writeAtomic renames a new file into place: a write shows as a new inode. */
const inode = (file: string) => statSync(file).ino;

describe("dirty-set flush", { timeout: 20000 }, () => {
  it("rewrites only the agents that changed, and the index only when it changed", async () => {
    const h = await harness({ brains: { tools: toolBrain } });
    const a = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const b = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.host.settle();
    h.host.flush();
    const files = { a: stateFile(h, `agents/${a.id}.json`), b: stateFile(h, `agents/${b.id}.json`), index: stateFile(h, "index.json") };
    const before = { a: inode(files.a), b: inode(files.b), index: inode(files.index) };

    // Nothing changed: nothing written.
    h.host.flush();
    expect({ a: inode(files.a), b: inode(files.b), index: inode(files.index) }).toEqual(before);

    // One agent's metadata: only its file.
    await h.host.setMetadata(a.id, { team: "x" });
    expect(inode(files.a)).not.toBe(before.a);
    expect(inode(files.b)).toBe(before.b);
    expect(inode(files.index)).toBe(before.index);

    // A turn: that agent's file and the index (turn counter), not the other agent's.
    const a2 = inode(files.a);
    await h.host.send(a.id, "hi", {});
    await h.host.settle();
    h.host.flush();
    expect(inode(files.a)).not.toBe(a2);
    expect(inode(files.b)).toBe(before.b);
    expect(inode(files.index)).not.toBe(before.index);

    // Everything still comes back after a restart.
    await h.stop();
    const again = await harness({ brains: { tools: toolBrain }, root: h.root });
    expect(again.agents.get(a.id)).toMatchObject({ metadata: { team: "x" }, status: "closed" });
    expect(again.agents.get(b.id)).toBeTruthy();
  });
});

describe("archived-agent retention", { timeout: 20000 }, () => {
  const agentFiles = (h: Harness) => readdirSync(stateFile(h, "agents")).sort();

  it("drops the oldest archived agents past the cap, and those past the age limit, files included", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { maxArchivedAgents: 2, archivedRetentionMs: 60_000 } });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await h.host.createChat({ cwd: h.repo, model: "faux/tools" })).id);
    const open = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    for (const id of ids) {
      await h.host.archive(id);
      await new Promise((resolve) => setTimeout(resolve, 5)); // Distinct archivedAt.
    }
    await h.host.settle();

    expect(h.host.pruneArchived()).toEqual(ids.slice(0, 2));
    expect([...h.host.agents.keys()].sort()).toEqual([...ids.slice(2), open.id].sort());
    expect(agentFiles(h)).toEqual([...ids.slice(2), open.id].map((id) => `${id}.json`).sort());
    expect(h.host.pruneArchived()).toEqual([]);

    // Past the age limit: every archived one goes; the open agent stays.
    expect(h.host.pruneArchived(Date.now() + 120_000)).toEqual(ids.slice(2));
    expect(agentFiles(h)).toEqual([`${open.id}.json`]);

    // Not back after a restart, and new ids do not reuse theirs.
    await h.stop();
    const again = await harness({ brains: { tools: toolBrain }, root: h.root });
    expect([...again.host.agents.keys()]).toEqual([open.id]);
    expect((await again.host.createChat({ cwd: again.repo, model: "faux/tools" })).id).toBe("agent-6");
  });

  it("keeps archived agents an undelivered hook, an interrupted turn or an open child still refers to", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { maxArchivedAgents: 0, archivedRetentionMs: 1 } });
    // An archive handler that never finishes keeps the archive hook in the journal.
    let hold = true;
    h.host.addHook("agent.archive.after", (payload: { agent: { id: string } }) =>
      hold ? new Promise(() => {}) : payload,
    );
    const journaled = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.host.archive(journaled.id);
    hold = false;

    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: parent.id });
    await h.host.archive(parent.id);

    const interrupted = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.host.archive(interrupted.id);
    (h.host as any).interrupted.push({ id: interrupted.id, turnId: null, waitingOn: [] });

    const plain = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.host.archive(plain.id);
    // Its own archive hook settles (the held one never does, so no settle()).
    await waitFor(() => !(h.host as any).journal.some((e: any) => e.payload.agent.id === plain.id));

    expect(h.host.pruneArchived(Date.now() + 10_000)).toEqual([plain.id]);
    for (const id of [journaled.id, parent.id, interrupted.id]) expect(existsSync(stateFile(h, `agents/${id}.json`))).toBe(true);
  });
});

describe("archived-agent retention: ancestors and session files", { timeout: 20000 }, () => {
  it("keeps every ancestor of an agent that is not archived, up to the root", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { maxArchivedAgents: 0, archivedRetentionMs: 1 } });
    const root = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const middle = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: root.id });
    const leaf = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: middle.id });
    const unrelated = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    await h.host.archive(root.id);
    await h.host.archive(middle.id);
    await h.host.archive(unrelated.id);
    await h.host.settle();
    expect(h.host.agents.get(leaf.id)!.archivedAt).toBeFalsy();
    expect(h.host.pruneArchived(Date.now() + 10_000)).toEqual([unrelated.id]);
    for (const id of [root.id, middle.id, leaf.id]) expect(h.host.agents.has(id)).toBe(true);
  });

  it("removes an archived agent's session file only inside the host's sessions directory", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { maxArchivedAgents: 0, archivedRetentionMs: 1 } });
    const sessions = path.join(h.root, "host", "sessions");
    mkdirSync(sessions, { recursive: true });
    const inside = path.join(sessions, "a.jsonl");
    const outside = path.join(h.root, "outside.jsonl");
    writeFileSync(inside, "{}");
    writeFileSync(outside, "{}");
    const a = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const b = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    h.host.agents.get(a.id)!.sessionFile = inside;
    h.host.agents.get(b.id)!.sessionFile = outside;
    await h.host.archive(a.id);
    await h.host.archive(b.id);
    await h.host.settle();
    expect(h.host.pruneArchived(Date.now() + 10_000).sort()).toEqual([a.id, b.id].sort());
    expect(existsSync(inside)).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });
});

describe("permission timeout", { timeout: 20000 }, () => {
  async function waitingChild(h: Harness) {
    const parent = await h.host.createChat({ cwd: h.repo, model: "faux/tools" });
    const child = await h.agents.create({ model: "faux/tools", cwd: h.repo, parentId: parent.id });
    writeFileSync(path.join(h.repo, "notes.txt"), "notes");
    await h.host.send(child.id, `TOOL read ${JSON.stringify({ path: "notes.txt" })}`, {});
    const request = await waitFor(() => h.host.agents.get(child.id)!.pendingPermissions[0]);
    return { child, request };
  }

  it("denies an unanswered request once, releases the turn, and refuses a late answer", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { permissionTimeoutMs: 300 } });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    const { child, request } = await waitingChild(h);
    const resolved = () => events.filter((e) => e.type === "permission.resolved" && e.requestId === request.id);
    await waitFor(() => resolved().length > 0);
    expect(resolved()[0]).toMatchObject({
      response: { behavior: "deny", message: "Permission request timed out", cancelled: true, reason: "timeout" },
    });
    expect(h.host.agents.get(child.id)!.pendingPermissions).toEqual([]);
    await h.host.settle();
    // The turn went on with the denial and ended.
    expect(h.host.agents.get(child.id)!.status).toBe("idle");
    expect(h.host.timeline(child.id).at(-1)?.item).toMatchObject({ type: "assistant_message", text: expect.stringContaining("ERR") });
    await expect(h.host.answerPermission(child.id, request.id, { behavior: "allow" })).rejects.toThrow("No pending request");
    expect(resolved()).toHaveLength(1);
    expect(h.host.log.some((line) => line.startsWith(`permission.timeout ${child.id} ${request.id}`))).toBe(true);
  });

  it("fires agent.permission.after with reason timeout, so plugins refresh", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { permissionTimeoutMs: 200 } });
    const after: Array<{ requestId: string; resolution: Record<string, unknown> }> = [];
    h.host.addHook("agent.permission.after", (payload: { requestId: string; resolution: Record<string, unknown> }) => {
      after.push(payload);
    });
    const { request } = await waitingChild(h);
    await waitFor(() => after.length > 0);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ requestId: request.id, resolution: { behavior: "deny", reason: "timeout" } });
  });

  it("clamps a huge timeout (30 days or more, Infinity) instead of overflowing to 1ms", async () => {
    for (const permissionTimeoutMs of [3_000_000_000, Infinity]) {
      const h = await harness({ brains: { tools: toolBrain }, hostOptions: { permissionTimeoutMs } });
      const { child } = await waitingChild(h);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(h.host.agents.get(child.id)!.pendingPermissions, String(permissionTimeoutMs)).toHaveLength(1);
      expect(h.host.log.some((line) => line.startsWith("permission.timeout"))).toBe(false);
    }
  });

  it("does not fire after an answer that came first", async () => {
    const h = await harness({ brains: { tools: toolBrain }, hostOptions: { permissionTimeoutMs: 300 } });
    const events: AgentEvent[] = [];
    h.agents.subscribe((event) => events.push(event));
    const { child, request } = await waitingChild(h);
    await h.host.answerPermission(child.id, request.id, { behavior: "allow" });
    await h.host.settle();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const resolved = events.filter((e) => e.type === "permission.resolved" && e.requestId === request.id);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ response: { behavior: "allow" } });
    expect(h.host.timeline(child.id).at(-1)?.item).toMatchObject({ text: expect.stringContaining("OK") });
    expect(h.host.log.some((line) => line.startsWith("permission.timeout"))).toBe(false);
  });
});
