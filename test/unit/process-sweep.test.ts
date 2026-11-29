import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRegistry,
  endGroups,
  findStale,
  parseEtime,
  parseProcStatPgid,
  parsePs,
  parseWinProcesses,
  readRegistry,
  recordForTest,
  type SweepDeps,
  staleGroups,
  staleTrees,
  sweepLeftovers,
  tagCommand,
} from "../../host/process-sweep.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-sweep-"));
  dirs.push(dir);
  return dir;
}

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const entry = (pid: number, startedAt: number, run = "old") => ({ pid, startedAt, run, agent: "agent-1" });

function fakeDeps(platform: NodeJS.Platform, outputs: Record<string, string | null> = {}) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const kills: Array<[number, string]> = [];
  const deps: SweepDeps = {
    platform,
    exec(file, args) {
      calls.push({ file, args });
      const name = path.win32.basename(file);
      return name in outputs ? outputs[name]! : "";
    },
    kill(pid, signal) {
      kills.push([pid, signal]);
    },
    now: () => NOW,
    selfPid: 999,
  };
  return { deps, calls, kills };
}

describe("tagging commands", () => {
  it("leaves commands alone on Linux (the environment tags are readable there)", () => {
    expect(tagCommand("ls", { registryDir: "/r", runId: "run", agentId: "agent-1", platform: "linux" })).toBe("ls");
  });

  it("records the shell pid, start time and agent first on macOS, quoting the registry path", () => {
    const tagged = tagCommand("ls", { registryDir: "/it's here", runId: "run", agentId: "agent-1", platform: "darwin", now: NOW });
    expect(tagged).toBe(`{ printf '%s ${NOW / 1000} agent-1\\n' "$$" >> '/it'\\''s here/run.pids'; } 2>/dev/null || true\nls`);
  });

  it("records the Windows pid from Git Bash, with a forward-slash path", () => {
    const tagged = tagCommand("dir", {
      registryDir: "C:\\Users\\me\\home\\tool-pids",
      runId: "run",
      agentId: "bad id;rm",
      platform: "win32",
      now: NOW,
    });
    expect(tagged).toContain("/proc/$$/winpid");
    expect(tagged).toContain("'C:/Users/me/home/tool-pids/run.pids'");
    expect(tagged).toContain(` ${NOW / 1000} ?\\n`);
    // `read` fails at EOF on winpid (no trailing newline) though it set the value: the value is tested.
    expect(tagged).toContain(`read -r __pimon_pid < /proc/$$/winpid; [ -n "$__pimon_pid" ] && printf`);
    expect(tagged.endsWith("} 2>/dev/null || true\ndir")).toBe(true);
  });

  it.skipIf(process.platform === "win32")("records a winpid that has no trailing newline, and keeps $? at 0 for the command", () => {
    const dir = tmp();
    const winpid = path.join(dir, "winpid");
    writeFileSync(winpid, "4242");
    // Git Bash's /proc/$$/winpid, played by a file without a trailing newline.
    const command = tagCommand("echo status=$?", { registryDir: dir, runId: "r1", agentId: "agent-7", platform: "win32", now: NOW })
      .replace("/proc/$$/winpid", winpid)
      .replace(`'${dir.replace(/\\/g, "/")}/r1.pids'`, `'${path.join(dir, "r1.pids")}'`);
    expect(spawnSync("bash", ["-c", command], { encoding: "utf8" }).stdout).toBe("status=0\n");
    expect(readFileSync(path.join(dir, "r1.pids"), "utf8")).toBe(`4242 ${NOW / 1000} agent-7\n`);
    // No winpid at all: nothing recorded, and the command still starts with $? = 0.
    rmSync(winpid);
    rmSync(path.join(dir, "r1.pids"));
    expect(spawnSync("bash", ["-c", command], { encoding: "utf8" }).stdout).toBe("status=0\n");
    expect(existsSync(path.join(dir, "r1.pids"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("writes a line the sweep reads back when bash runs it", () => {
    const dir = tmp();
    const command = tagCommand("echo ran", { registryDir: dir, runId: "r1", agentId: "agent-7", platform: "darwin" });
    const result = spawnSync("bash", ["-c", command], { encoding: "utf8" });
    expect(result.stdout).toBe("ran\n");
    const [line] = readRegistry(dir, "other");
    expect(line).toMatchObject({ run: "r1", agent: "agent-7" });
    expect(line!.pid).toBeGreaterThan(1);
    expect(Math.abs(line!.startedAt - Date.now())).toBeLessThan(5_000);
    // An unwritable registry does not stop the command.
    const failing = tagCommand("echo still", { registryDir: path.join(dir, "missing"), runId: "r", agentId: "a", platform: "darwin" });
    expect(spawnSync("bash", ["-c", failing], { encoding: "utf8" })).toMatchObject({ stdout: "still\n", stderr: "" });
    const status = tagCommand("echo status=$?", { registryDir: path.join(dir, "missing"), runId: "r", agentId: "a", platform: "darwin" });
    expect(spawnSync("bash", ["-c", status], { encoding: "utf8" }).stdout).toBe("status=0\n");
  });
});

describe("registry", () => {
  it("reads earlier runs only, skips torn lines, and clears them", () => {
    const dir = tmp();
    recordForTest(dir, "old", 101, NOW, "agent-1");
    recordForTest(dir, "current", 202, NOW);
    appendFileSync(path.join(dir, "old.pids"), "303 17");
    expect(readRegistry(dir, "current")).toEqual([{ pid: 101, startedAt: NOW, run: "old", agent: "agent-1" }, { pid: 303, startedAt: 17_000, run: "old", agent: null }]);
    clearRegistry(dir, "current");
    expect(readdirSync(dir)).toEqual(["current.pids"]);
    expect(readRegistry(path.join(dir, "nope"), "x")).toEqual([]);
  });
});

describe("Linux", () => {
  it("reads the pgid from /proc/<pid>/stat even when the command name holds spaces and parens", () => {
    expect(parseProcStatPgid("4242 (sleep (x) y) S 1 4240 4240 0 -1")).toBe(4240);
  });
});

describe("macOS", () => {
  it("parses ps elapsed times", () => {
    expect(parseEtime("00:05")).toBe(5);
    expect(parseEtime("01:02:03")).toBe(3723);
    expect(parseEtime("2-01:02:03")).toBe(2 * 86400 + 3723);
    expect(parseEtime("junk")).toBeNull();
  });

  it("finds registered groups still alive, guards pid reuse, and spares the daemon's own group", () => {
    const rows = parsePs(
      [
        "  999   500   10:00", // the daemon, in group 500
        "  100   100   00:30", // leader of a registered group, started when recorded
        "  101   100   00:20",
        "  200   200   00:05", // pid 200 recycled: started long after it was recorded
        "  301   300   00:10", // group 300's leader exited; its child started after the record
        "garbage line",
      ].join("\n"),
      NOW,
    );
    expect(rows).toHaveLength(5);
    const found = staleGroups(
      [entry(100, NOW - 31_000), entry(200, NOW - 3_600_000), entry(300, NOW - 60_000), entry(500, NOW - 600_000), entry(400, NOW)],
      rows,
      999,
    );
    expect(found.map((p) => [p.pid, p.pgid])).toEqual([[100, 100], [101, 100], [301, 300]]);
  });

  it("finds them through ps, then ends each group with TERM and KILL", async () => {
    const dir = tmp();
    recordForTest(dir, "old", 100, NOW - 30_000);
    const { deps, calls, kills } = fakeDeps("darwin", { ps: "100 100 00:30\n101 100 00:29\n" });
    const stale = findStale("home", "current", dir, deps)!;
    expect(calls[0]).toEqual({ file: "ps", args: ["-A", "-o", "pid=,pgid=,etime="] });
    expect(stale).toHaveLength(2);
    expect(await endGroups(stale, 1, deps)).toEqual([100]);
    expect(kills).toEqual([[-100, "SIGTERM"], [-100, "SIGKILL"]]);
  });

  it("does nothing without a registry entry", () => {
    const { deps, calls } = fakeDeps("darwin");
    expect(findStale("home", "current", tmp(), deps)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("keeps the registry when ps could not run, and clears it after a sweep", async () => {
    const dir = tmp();
    recordForTest(dir, "old", 100, NOW - 30_000);
    const failed = fakeDeps("darwin", { ps: null });
    expect(findStale("home", "current", dir, failed.deps)).toBeNull();
    expect(await sweepLeftovers("home", "current", dir, failed.deps)).toBeNull();
    expect(failed.kills).toEqual([]);
    expect(readdirSync(dir)).toEqual(["old.pids"]);

    const ok = fakeDeps("darwin", { ps: "100 100 00:30\n" });
    expect(await sweepLeftovers("home", "current", dir, ok.deps)).toMatchObject({ ended: [100] });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("Windows", () => {
  it("parses the CIM process list", () => {
    expect(parseWinProcesses("10 4 1000\r\n\r\nbad\r\n11 10 2000")).toEqual([
      { pid: 10, ppid: 4, createdAt: 1000 },
      { pid: 11, ppid: 10, createdAt: 2000 },
    ]);
  });

  it("finds a live shell and its tree, orphans of a dead shell, and skips reused pids", () => {
    const rows = [
      { pid: 10, ppid: 999, createdAt: NOW - 30_000 }, // registered shell, alive
      { pid: 11, ppid: 10, createdAt: NOW - 29_000 },
      { pid: 12, ppid: 11, createdAt: NOW - 28_000 },
      { pid: 13, ppid: 10, createdAt: NOW - 90_000 }, // older than its "parent": a reused parent id
      { pid: 21, ppid: 20, createdAt: NOW - 50_000 }, // shell 20 exited, its child lives on
      { pid: 30, ppid: 4, createdAt: NOW - 1_000 }, // pid 30 reused by something else
      { pid: 31, ppid: 30, createdAt: NOW - 500 },
    ];
    const found = staleTrees([entry(10, NOW - 30_000), entry(20, NOW - 60_000), entry(30, NOW - 3_600_000), entry(999, NOW)], rows, 999);
    expect(found.map((p) => [p.pid, p.pgid])).toEqual([[10, 10], [11, 10], [12, 10], [21, 20]]);
  });

  it("never ends the daemon, its ancestors or its children, nor walks through them", () => {
    const rows = [
      { pid: 10, ppid: 4, createdAt: NOW - 60_000 }, // an old run's shell that started this daemon
      { pid: 11, ppid: 10, createdAt: NOW - 59_000 }, // e.g. `npm run daemon`
      { pid: 999, ppid: 11, createdAt: NOW - 58_000 }, // the daemon
      { pid: 1000, ppid: 999, createdAt: NOW - 1_000 }, // the daemon's own tool shell
      { pid: 12, ppid: 10, createdAt: NOW - 50_000 }, // a sibling the old shell left running
      { pid: 20, ppid: 4, createdAt: NOW - 40_000 }, // another old shell...
      { pid: 21, ppid: 20, createdAt: NOW - 39_000 },
    ];
    // ...whose registered pid is reused by the daemon (pid 999 recorded by an older run).
    const found = staleTrees([entry(10, NOW - 60_000), entry(11, NOW - 59_000), entry(20, NOW - 40_000), entry(999, NOW - 58_000)], rows, 999);
    expect(found.map((p) => p.pid)).toEqual([20, 21]);
    // Even a registered tree that reaches the daemon (a pid reused as parent) stops there.
    const reached = staleTrees([entry(50, NOW - 90_000)], [{ pid: 999, ppid: 50, createdAt: NOW - 1_000 }, { pid: 1000, ppid: 999, createdAt: NOW - 500 }], 999);
    expect(reached).toEqual([]);
  });

  it("finds them through PowerShell, then ends each with taskkill /F /T", async () => {
    const dir = tmp();
    recordForTest(dir, "old", 10, NOW - 30_000);
    const { deps, calls } = fakeDeps("win32", { "powershell.exe": `10 1 ${NOW - 30_000}\r\n11 10 ${NOW - 29_000}\r\n` });
    const stale = findStale("home", "current", dir, deps)!;
    const program = (file: string) => path.win32.basename(file).replace(/\.exe$/i, "").toLowerCase();
    expect(program(calls[0]!.file)).toBe("powershell");
    expect(calls[0]!.args.at(-1)).toContain("Win32_Process");
    expect(stale.map((p) => p.pid)).toEqual([10, 11]);
    expect(await endGroups(stale, 1, deps)).toEqual([10]);
    // 11 went with its parent's tree.
    expect(calls.slice(1).map((c) => [program(c.file), ...c.args])).toEqual([["taskkill", "/F", "/T", "/PID", "10"]]);
  });

  it("runs PowerShell from SystemRoot, keeps the registry when it fails, and counts only trees taskkill ended", async () => {
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = "C:\\Windows";
    try {
      const dir = tmp();
      recordForTest(dir, "old", 10, NOW - 30_000);
      const failed = fakeDeps("win32", { "powershell.exe": null });
      expect(await sweepLeftovers("home", "current", dir, failed.deps)).toBeNull();
      expect(failed.calls[0]!.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(readdirSync(dir)).toEqual(["old.pids"]);

      // Shell 20 is dead: its two children are separate trees. taskkill fails on 21, so 22 is still tried.
      const { deps, calls } = fakeDeps("win32", { "taskkill.exe": null });
      const stale = [
        { pid: 21, pgid: 20, run: "old", agent: null, ppid: 20 },
        { pid: 23, pgid: 20, run: "old", agent: null, ppid: 21 },
      ];
      expect(await endGroups(stale, 1, deps)).toEqual([]);
      expect(calls.map((c) => c.args.at(-1))).toEqual(["21", "23"]);
      expect(calls[0]!.file).toBe("C:\\Windows\\System32\\taskkill.exe");
    } finally {
      if (saved === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = saved;
    }
  });
});

