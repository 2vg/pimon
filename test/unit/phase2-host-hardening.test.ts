// Regression tests for Phase 2 host durability, turn-slot concurrency, MCP validation, and tool guards.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkMcpServers } from "../../host/mcp-servers.ts";
import { deepMerge } from "../../host/session-helpers.ts";
import { loadHostState } from "../../host/state-store.ts";
import { permissionRequestOf } from "../../host/tool-requests.ts";
import { TurnSlotTracker } from "../../host/turn-scheduler.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-p2-"));
  dirs.push(dir);
  return dir;
}

describe("TurnSlotTracker parallel permission safety", () => {
  it("releases the slot once across parallel tool approvals and re-acquires only when all settle", async () => {
    const slots = new TurnSlotTracker(1);
    expect(await slots.semaphore!.acquire()).toBe(true);
    slots.claimAcquired("worker");
    expect(slots.inUse).toBe(1);

    // Tool 1 blocks on approval -> slot released.
    expect(slots.suspendForPermission("worker")).toBe(true);
    expect(slots.inUse).toBe(0);
    // Tool 2 blocks on approval in parallel -> tracked without double-releasing.
    expect(slots.suspendForPermission("worker")).toBe(true);
    expect(slots.inUse).toBe(0);

    // Parent takes the freed slot to answer approvals.
    expect(await slots.semaphore!.acquire()).toBe(true);
    slots.claimAcquired("parent");
    expect(slots.inUse).toBe(1);

    // Tool 1 answered while Tool 2 is still waiting -> worker must NOT block or steal slot yet.
    expect(await slots.resumeAfterPermission("worker", undefined, () => false)).toBe(true);
    expect(slots.has("worker")).toBe(false);
    expect(slots.inUse).toBe(1);

    // Parent finishes and releases the slot; Tool 2 answered -> worker re-acquires the slot.
    slots.release("parent");
    expect(slots.inUse).toBe(0);
    expect(await slots.resumeAfterPermission("worker", undefined, () => false)).toBe(true);
    expect(slots.has("worker")).toBe(true);
    expect(slots.inUse).toBe(1);

    // Defensive: claiming a second permit for the same agent releases the excess permit instead of leaking.
    expect(slots.release("worker")).toBe(true);
    expect(slots.inUse).toBe(0);
  });
});

describe("loadHostState counter restoration and orphaned permissions", () => {
  it("raises nextId, nextTurn, nextRequest, and nextJournal above all persisted records and captures orphaned permissions", () => {
    const dir = tmp();
    const agentsDir = path.join(dir, "state", "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      path.join(dir, "state", "index.json"),
      JSON.stringify({ version: 2, nextId: 2, nextTurn: 2, nextRequest: 2, nextJournal: 2, journal: [{ id: "hook-9", name: "agent.turn.after", payload: {} }] }),
    );
    writeFileSync(
      path.join(agentsDir, "agent-7.json"),
      JSON.stringify({
        record: {
          id: "agent-7",
          provider: "pi",
          model: "m",
          cwd: dir,
          workspaceId: null,
          parentId: null,
          status: "running",
          title: null,
          archivedAt: null,
          activeTurn: { turnId: "turn-12", startedAt: new Date().toISOString() },
          currentModeId: "default",
          thinkingOptionId: null,
          options: null,
          pendingPermissions: [{ id: "perm-15", provider: "pi", name: "Bash", kind: "tool", title: "Bash: ls", input: {}, detail: {}, actions: [] }],
          outbox: [{ id: "msg-20", text: "hi" }],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          sessionFile: null,
        },
        timeline: [{ turnId: "turn-14", item: { type: "user_message", text: "hi" } }],
      }),
    );

    const loaded = loadHostState(dir, () => {});
    expect(loaded.counters).toEqual({ nextId: 8, nextTurn: 15, nextRequest: 16, nextJournal: 21 });
    expect(loaded.orphanedPermissions).toEqual([{ agentId: "agent-7", requestId: "perm-15" }]);
    expect(loaded.agents.get("agent-7")!.pendingPermissions).toEqual([]);
    expect(loaded.agents.get("agent-7")!.labels).toEqual({});
    expect(loaded.agents.get("agent-7")!.metadata).toEqual({});
  });
});

describe("tool-requests and mcp-servers hardening", () => {
  it("classifies powershell calls as shell permission requests", () => {
    const req = permissionRequestOf("perm-1", "powershell", { command: "Get-ChildItem" });
    expect(req.name).toBe("PowerShell");
    expect(req.detail).toEqual({ type: "shell", command: "Get-ChildItem" });
  });

  it("rejects whitespace-only stdio commands, duplicate case-insensitive headers, and URL credentials", () => {
    expect(typeof checkMcpServers({ a: { type: "stdio", command: "   " } })).toBe("string");
    expect(typeof checkMcpServers({ a: { type: "http", url: "http://127.0.0.1:8080", headers: { Authorization: "a", authorization: "b" } } })).toBe("string");
    expect(typeof checkMcpServers({ a: { type: "http", url: "http://user:pass@127.0.0.1:8080" } })).toBe("string");
  });

  it("deepMerge preserves non-plain objects like Date and RegExp", () => {
    const d = new Date("2026-01-01T00:00:00Z");
    const r = /abc/i;
    const out = deepMerge({ a: { x: 1 }, d: new Date(0) }, { a: { y: 2 }, d, r });
    expect(out.a).toEqual({ x: 1, y: 2 });
    expect(out.d).toBe(d);
    expect(out.r).toBe(r);
  });
});
