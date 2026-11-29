// Crash recovery, idle sessions and per-agent settings. A crash is simulated by copying the data
// directory while the first host is mid-work (what kill -9 leaves on disk) and starting a second
// host on the copy.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRegistry, tagCommand } from "../../host/process-sweep.ts";
import { calls } from "../../host/scripted-models.ts";
import delegatePlugin from "../fixtures/delegate-plugin.ts";
import { call, createHarness, type Harness, type HarnessOptions, say, type View } from "../support/core-harness.ts";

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

const PERMISSION_EVENT = /is waiting on a tool request `(perm-\d+)`/;
const AGENT_IN_EVENT = /\(agent (agent-\d+)/;

/** A harness with the delegation fixture (leads delegate to workers, workers' requests reach their lead). */
async function harness(options: HarnessOptions): Promise<Harness> {
  return createHarness({ ...options, start: [{ plugin: delegatePlugin }] });
}

/** Delegates on "go" (the worker asks before the tools in `ask`); answers permission events only when `approve`. */
function leadBrain(approve: boolean, ask: string[] = ["bash"], extra: Record<string, unknown> = {}) {
  return (view: View) => {
    for (const text of view.pending) {
      if (text.trim() === "go") return call("delegate", { model: "faux/worker", title: "Build", brief: "touch built.txt", ask, ...extra });
      if (approve && PERMISSION_EVENT.test(text)) {
        return call("respond_permission", {
          agentId: AGENT_IN_EVENT.exec(text)![1],
          requestId: PERMISSION_EVENT.exec(text)![1],
          decision: "allow",
        });
      }
    }
    return say("noted");
  };
}

/** Runs `touch built.txt` on its brief, and again when the host says the daemon restarted. */
const workerBrain = (view: View) => {
  if (view.pending.some((t) => t.includes("<brief>") || t.includes("[Host] The daemon restarted"))) {
    return call("bash", { command: "touch built.txt" });
  }
  return view.last.role === "toolResult" ? say(`done: ${view.last.text.slice(0, 40)}`) : say("idle");
};

async function startLead(h: Harness) {
  const chat = await h.host.createChat({ cwd: h.repo, model: "faux/lead", title: "Matter", labels: { role: "lead" } });
  await h.host.settle();
  return chat.id;
}

/** What kill -9 would leave: the first host's data directory as it is on disk right now. */
function crashCopy(h: Harness): string {
  h.host.flush();
  const root = mkdtempSync(path.join(os.tmpdir(), "pimon-crash-"));
  dirs.push(root);
  cpSync(h.root, root, { recursive: true });
  return root;
}

const leadEvents = (h: Harness) =>
  h.viewsOf("lead").flatMap((v) => v.pending).filter((t) => t.includes("[Worker]"));

describe("crash recovery", { timeout: 20000 }, () => {
  async function crashWhileWaitingOnApproval() {
    const first = await harness({ brains: { lead: leadBrain(false), worker: workerBrain } });
    const leadId = await startLead(first);
    await first.host.send(leadId, "go", {});
    const worker = await waitFor(() => [...first.host.agents.values()].find((a) => a.pendingPermissions.length > 0));
    await first.host.settle();
    const root = crashCopy(first);
    await first.stop();
    // Agents keep their cwd (the first run's repo), so it stays until the test ends.
    dirs.push(first.root);
    return { root, leadId, workerId: worker.id, repo: first.repo };
  }

  it("ends a turn the daemon died in as failed, saying what it waited on", async () => {
    const { root, workerId, repo } = await crashWhileWaitingOnApproval();
    const second = await harness({ brains: { lead: leadBrain(true), worker: workerBrain }, root });
    harnesses.push(second);
    expect(second.recovered.interrupted).toEqual([workerId]);
    const notice = await waitFor(() => leadEvents(second).find((t) => t.includes("failed")));
    expect(notice).toContain("The daemon stopped during this turn");
    expect(notice).toContain("waiting on approval for: Bash: touch built.txt");
    expect(existsSync(path.join(repo, "built.txt"))).toBe(false);
  });

  it("can instead resume the turn, so the tool call asks for approval again and then runs", async () => {
    const { root, workerId, repo } = await crashWhileWaitingOnApproval();
    const second = await harness({
      brains: { lead: leadBrain(true), worker: workerBrain },
      root,
      hostOptions: { onInterrupted: "resume" },
    });
    harnesses.push(second);
    expect(second.recovered.interrupted).toEqual([workerId]);
    await waitFor(() => existsSync(path.join(repo, "built.txt")));
    const finished = await waitFor(() => leadEvents(second).find((t) => t.includes("finished a turn")));
    expect(finished).toContain(workerId);
    expect(second.host.log.join("\n")).toMatch(new RegExp(`permission\\.resolved ${workerId} perm-\\d+ allow`));
  });

  it("delivers a message a crash caught between send and transcript", async () => {
    // One turn slot, held by a slow worker: a message to the lead waits for it in memory.
    const worker = (view: View) =>
      view.pending.some((t) => t.includes("<brief>")) ? call("bash", { command: "sleep 3" }) : say("done");
    const first = await harness({
      brains: { lead: leadBrain(true, []), worker },
      hostOptions: { maxRunningTurns: 1 },
    });
    const leadId = await startLead(first);
    await first.host.send(leadId, "go", {});
    await waitFor(() => [...first.host.agents.values()].some((a) => a.parentId && a.status === "running"));
    // The lead's turn is over and the worker holds the only slot.
    await waitFor(() => first.host.agents.get(leadId)!.status !== "running" && first.host.slotsInUse() === 1);
    await first.host.send(leadId, "remember the codeword PLUM", {});
    expect(first.host.agents.get(leadId)!.outbox?.map((e) => e.text)).toContain("remember the codeword PLUM");
    const root = crashCopy(first);
    await first.stop().catch(() => undefined);
    dirs.push(first.root);

    const second = await harness({ brains: { lead: leadBrain(true, []), worker }, root });
    harnesses.push(second);
    expect(second.recovered.resentMessages).toBeGreaterThanOrEqual(1);
    await waitFor(() => second.viewsOf("lead").some((v) => v.userTexts.some((t) => t.includes("PLUM"))));
    await second.host.settle();
    expect(second.host.agents.get(leadId)!.outbox ?? []).toEqual([]);
  });

  it("re-delivers a completion notice that a crash cut off", async () => {
    // First run: the plugin's turn-end handler never gets to run for the worker (the crash point).
    const first = await harness({
      brains: { lead: leadBrain(true), worker: workerBrain },
      wrapHooks: (name, handler) =>
        name === "agent.turn.after"
          ? (payload: any, context: any) =>
              payload.agent.labels?.role === "worker" ? new Promise(() => {}) : handler(payload, context)
          : handler,
    });
    const leadId = await startLead(first);
    await first.host.send(leadId, "go", {});
    await waitFor(() => existsSync(path.join(first.repo, "built.txt")));
    await waitFor(() => first.host.log.some((l) => /turn\.end agent-2 /.test(l)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(leadEvents(first).some((t) => t.includes("finished a turn"))).toBe(false);
    const root = crashCopy(first);
    await first.stop().catch(() => undefined);
    dirs.push(first.root);

    const second = await harness({ brains: { lead: leadBrain(true), worker: workerBrain }, root });
    harnesses.push(second);
    expect(second.recovered.redelivered).toBeGreaterThanOrEqual(1);
    const finished = await waitFor(() => leadEvents(second).find((t) => t.includes("finished a turn")));
    expect(finished).toContain("done:");
  });
});

describe("state on disk", { timeout: 20000 }, () => {
  it("writes one file per agent, and migrates the first single-file layout", async () => {
    const fs = await import("node:fs");
    const first = await harness({ brains: { lead: () => say("ok") } });
    const leadId = await startLead(first);
    await first.stop();
    const stateDir = path.join(first.root, "host", "state");
    expect(fs.readdirSync(path.join(stateDir, "agents"))).toEqual([`${leadId}.json`]);

    // Rewrite it as the old single file, as an earlier version left it.
    const index = JSON.parse(fs.readFileSync(path.join(stateDir, "index.json"), "utf8"));
    const { record, timeline } = JSON.parse(fs.readFileSync(path.join(stateDir, "agents", `${leadId}.json`), "utf8"));
    fs.writeFileSync(
      path.join(first.root, "host", "agents.json"),
      JSON.stringify({ ...index, agents: [record], timelines: { [leadId]: timeline } }),
    );
    fs.rmSync(stateDir, { recursive: true });

    const second = await harness({ brains: { lead: () => say("ok") }, root: first.root });
    harnesses.push(second);
    expect(second.host.agents.get(leadId)!.labels.role).toBe("lead");
    expect(fs.existsSync(path.join(first.root, "host", "agents.json.migrated"))).toBe(true);
    second.host.flush();
    expect(fs.existsSync(path.join(stateDir, "agents", `${leadId}.json`))).toBe(true);
  });
});

// POSIX process groups (detached bash, `kill -pgid`); Windows' trees are covered by test/unit/process-sweep.test.ts.
describe.skipIf(process.platform === "win32")("leftover tool processes", { timeout: 20000 }, () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /**
   * A detached command as Pi's bash starts one, tagged like the host tags its commands: env markers
   * (Linux) and the pid registry in the host's data dir (macOS, Windows).
   */
  function tagged(root: string, homeId: string, run: string) {
    const command = tagCommand("exec sleep 30", { registryDir: path.join(root, "host", "tool-pids"), runId: run, agentId: "agent-9" });
    const child = spawn("bash", ["-c", command], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PIMON_HOME_ID: homeId, PIMON_RUN: run, PIMON_AGENT: "agent-9" },
    });
    child.unref();
    return child.pid!;
  }

  it("ends commands an earlier run of the same host left running, and only those", async () => {
    const first = await harness({ brains: { lead: () => say("ok") } });
    const homeId = first.host.homeId;
    await first.stop();
    const otherRoot = mkdtempSync(path.join(os.tmpdir(), "pi-other-"));
    dirs.push(otherRoot);
    const leftover = tagged(first.root, homeId, "earlier-run");
    const someoneElses = tagged(otherRoot, "another-host-id", "earlier-run");
    // The leftover has recorded itself before the second host looks (Linux reads env tags instead).
    const registry = path.join(first.root, "host", "tool-pids");
    await waitFor(() => process.platform === "linux" || readRegistry(registry, "now").some((e) => e.pid === leftover), 3000);
    try {
      const second = await harness({ brains: { lead: () => say("ok") }, root: first.root });
      harnesses.push(second);
      expect(second.recovered.killedGroups).toBe(1);
      await waitFor(() => !alive(leftover), 3000);
      expect(alive(someoneElses)).toBe(true);
      expect(second.host.log.join("\n")).toContain(`ended leftover tool process ${leftover}`);
    } finally {
      for (const pid of [leftover, someoneElses]) try { process.kill(-pid, "SIGKILL"); } catch {}
    }
  });

  it("ends what an agent's real bash command left behind in the background", async () => {
    let pid = 0;
    const worker = (view: View) => {
      if (view.pending.some((t) => t.includes("<brief>"))) {
        return call("bash", { command: "sleep 30 >/dev/null 2>&1 & echo PID=$!" });
      }
      return say(`done: ${view.last.text.slice(0, 40)}`);
    };
    const first = await harness({ brains: { lead: leadBrain(true, []), worker } });
    const leadId = await startLead(first);
    await first.host.send(leadId, "go", {});
    const result = await waitFor(() => first.viewsOf("worker").find((v) => /PID=\d+/.test(v.last.text)));
    pid = Number(/PID=(\d+)/.exec(result.last.text)![1]);
    try {
      await first.stop();
      expect(alive(pid)).toBe(true);
      const second = await harness({ brains: { lead: () => say("ok") }, root: first.root });
      harnesses.push(second);
      expect(second.recovered.killedGroups).toBe(1);
      await waitFor(() => !alive(pid), 3000);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  });
});

describe("idle sessions", () => {
  it("closes an idle session and reopens it with history and the plugin's tools on the next message", async () => {
    const h = await harness({
      brains: { lead: leadBrain(true), worker: workerBrain },
      hostOptions: { idleCloseMs: 150 },
    });
    harnesses.push(h);
    const leadId = await startLead(h);
    await waitFor(() => h.host.liveCount() === 0, 3000);
    expect(h.host.agents.get(leadId)!.status).toBe("closed");

    await h.host.send(leadId, "go", {});
    await waitFor(() => existsSync(path.join(h.repo, "built.txt")));
    await waitFor(() => leadEvents(h).find((t) => t.includes("finished a turn")));
    expect(h.viewsOf("lead").at(-1)!.toolNames).toContain("respond_permission");
    expect(h.host.log.some((l) => l.startsWith(`idle-close ${leadId}`))).toBe(true);
  });

  it("keeps a session open while it waits on approval, however long", async () => {
    const h = await harness({
      brains: { lead: leadBrain(false), worker: workerBrain },
      hostOptions: { idleCloseMs: 100 },
    });
    harnesses.push(h);
    const leadId = await startLead(h);
    await h.host.send(leadId, "go", {});
    const worker = await waitFor(() => [...h.host.agents.values()].find((a) => a.pendingPermissions.length > 0));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(h.host.inspect(worker.id).open).toBe(true);
    expect(h.host.agents.get(worker.id)!.pendingPermissions).toHaveLength(1);
  });
});

describe("concurrency limits", { timeout: 20000 }, () => {
  it("refuses a delegation over the cap at once (fail-fast), telling the lead", async () => {
    const lead = (view: View) => {
      if (view.pending.some((t) => t.trim() === "two")) {
        return calls([
          ["delegate", { model: "faux/worker", title: "A", brief: "a" }],
          ["delegate", { model: "faux/worker", title: "B", brief: "b" }],
        ]);
      }
      return say("noted");
    };
    const h = await harness({ brains: { lead, worker: () => say("working") }, hostOptions: { maxActiveChildren: 1 } });
    harnesses.push(h);
    const leadId = await startLead(h);
    await h.host.send(leadId, "two", {});
    await h.host.settle();
    const results = h.viewsOf("lead").map((v) => v.last).filter((l) => l.role === "toolResult");
    expect(results.some((r) => r.isError && r.text.includes("Concurrency limit"))).toBe(true);
    expect([...h.host.agents.values()].filter((a) => a.parentId)).toHaveLength(1);
  });

  it("does not deadlock at one turn slot: a worker waiting on approval gives its slot to the lead", async () => {
    const h = await harness({
      brains: { lead: leadBrain(true), worker: workerBrain },
      hostOptions: { maxRunningTurns: 1 },
    });
    harnesses.push(h);
    const leadId = await startLead(h);
    await h.host.send(leadId, "go", {});
    await waitFor(() => existsSync(path.join(h.repo, "built.txt")));
    await waitFor(() => leadEvents(h).find((t) => t.includes("finished a turn")));
    expect(h.host.log.some((l) => l.startsWith("slot wait"))).toBe(true);
  });

  it("never runs more turns at once than the cap", async () => {
    const lead = (view: View) => {
      if (view.pending.some((t) => t.trim() === "four")) {
        return calls([1, 2, 3, 4].map((n) => ["delegate", { model: "faux/worker", title: `T${n}`, brief: `FILE=f${n}.txt` }]));
      }
      return say("noted");
    };
    const worker = (view: View) => {
      const file = /FILE=(f\d\.txt)/.exec(view.pending.join("\n"))?.[1];
      return file ? call("bash", { command: `sleep 0.3 && touch ${file}` }) : say("done");
    };
    const h = await harness({ brains: { lead, worker }, hostOptions: { maxRunningTurns: 2 } });
    harnesses.push(h);
    const leadId = await startLead(h);
    let peak = 0;
    const sampler = setInterval(() => (peak = Math.max(peak, h.host.slotsInUse())), 5);
    await h.host.send(leadId, "four", {});
    await waitFor(() => [1, 2, 3, 4].every((n) => existsSync(path.join(h.repo, `f${n}.txt`))), 10_000);
    clearInterval(sampler);
    expect(peak).toBe(2);
  });
});

describe("reads through the guard", { timeout: 20000 }, () => {
  it("keeps a worker out of files outside its workspace, and lets it read its workspace unasked", async () => {
    const leadDecisions: string[] = [];
    const lead = (view: View) => {
      for (const text of view.pending) {
        if (text.trim() === "go") return call("delegate", { model: "faux/worker", title: "Read", brief: "read files" });
        if (PERMISSION_EVENT.test(text)) {
          leadDecisions.push(text);
          return call("respond_permission", {
            agentId: AGENT_IN_EVENT.exec(text)![1],
            requestId: PERMISSION_EVENT.exec(text)![1],
            decision: "deny",
            message: "Not your notes.",
          });
        }
      }
      return say("noted");
    };
    // Outside both the workspace and the daemon home (which would be a hard deny, not the gate).
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), "pimon-other-"));
    dirs.push(elsewhere);
    const otherNotes = path.join(elsewhere, "notes.md");
    writeFileSync(otherNotes, "other secrets");
    const worker = (view: View) => {
      if (view.pending.some((t) => t.includes("<brief>"))) return call("read", { path: "notes.txt" });
      if (view.last.toolName === "read" && !view.last.isError && view.last.text.includes("workspace notes")) {
        return call("read", { path: otherNotes });
      }
      return say(`last: ${view.last.text.slice(0, 80)}`);
    };
    const h = await harness({
      brains: { lead, worker },
      hostOptions: { gateReadsFor: (agent) => agent.labels.role === "worker" },
    });
    harnesses.push(h);
    writeFileSync(path.join(h.repo, "notes.txt"), "workspace notes");
    const leadId = await startLead(h);
    await h.host.send(leadId, "go", {});
    const final = await waitFor(() => h.viewsOf("worker").find((v) => v.last.text.includes("Not your notes.")));
    // The workspace read went through the guard and was allowed without asking anyone.
    expect(h.host.log.join("\n")).toMatch(/permission\.resolved agent-2 perm-1 allow/);
    // The outside read was put to the lead, who refused it.
    expect(leadDecisions).toHaveLength(1);
    expect(leadDecisions[0]).toContain(otherNotes);
    expect(final.last.isError).toBe(true);
    expect(final.last.text).not.toContain("other secrets");
  });
});

describe("per-agent settings", { timeout: 20000 }, () => {
  it("layers host settings with per-agent overrides, and honours a worker's own thinking level", async () => {
    const h = await harness({
      brains: { lead: leadBrain(false, ["bash"], { thinkingLevel: "high" }), worker: workerBrain },
      hostOptions: {
        thinkingLevel: "low",
        settingsFor: (agent) =>
          agent.labels.role === "lead" ? { compaction: { enabled: true } } : undefined,
      },
    });
    harnesses.push(h);
    const leadId = await startLead(h);
    await h.host.send(leadId, "go", {});
    const worker = await waitFor(() => [...h.host.agents.values()].find((a) => a.pendingPermissions.length > 0));
    expect(h.host.inspect(leadId)).toMatchObject({ open: true, compaction: true, thinkingLevel: "low" });
    expect(h.host.inspect(worker.id)).toMatchObject({ open: true, compaction: false, thinkingLevel: "high" });
  });
});
