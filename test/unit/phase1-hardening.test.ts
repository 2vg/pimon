// Regression tests for shared/ primitives and Phase 1 OS-boundary / security hardening.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { quoteSystemd, renderService } from "../../cli/service.ts";
import { acquireLock, isAlive, LockHeldError } from "../../daemon/lock.ts";
import { installWindowsHide, withWindowsHide } from "../../daemon/windows-hide.ts";
import { endGroups, parseProcStatPgid } from "../../host/process-sweep.ts";
import { KeyedMutex, sleep } from "../../shared/async.ts";
import { readJsonFile, writeAtomicFile, writeAtomicJson } from "../../shared/fs.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-p1-"));
  dirs.push(dir);
  return dir;
}

describe("shared/fs", () => {
  it("writes files atomically with fsync and reads BOM-prefixed JSON", () => {
    const dir = tmp();
    const file = path.join(dir, "nested", "data.json");
    writeAtomicJson(file, { a: 1 }, { fsync: true });
    expect(readJsonFile(file)).toEqual({ a: 1 });
    expect(readJsonFile(path.join(dir, "missing.json"))).toBeUndefined();

    writeAtomicFile(file, `\uFEFF{"bom":true}\n`);
    expect(readJsonFile(file)).toEqual({ bom: true });
  });
});

describe("shared/async", () => {
  it("KeyedMutex serializes tasks per key and continues after rejections", async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    const p1 = mutex.run("a", async () => {
      order.push("a1-start");
      await sleep(15);
      order.push("a1-end");
      throw new Error("boom");
    });
    const p2 = mutex.run("a", async () => {
      order.push("a2");
      return 42;
    });
    const p3 = mutex.run("b", async () => {
      order.push("b1");
      return 99;
    });
    await expect(p1).rejects.toThrow("boom");
    expect(await p2).toBe(42);
    expect(await p3).toBe(99);
    expect(order.indexOf("a1-end")).toBeLessThan(order.indexOf("a2"));
    expect(mutex.has("a")).toBe(false);
    expect(mutex.has("b")).toBe(false);
  });

  it("sleep removes abort listeners when timer completes normally", async () => {
    const ac = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => (added++, origAdd(...args))) as typeof origAdd;
    ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => (removed++, origRemove(...args))) as typeof origRemove;

    for (let i = 0; i < 5; i += 1) await sleep(2, ac.signal);
    expect(added).toBe(5);
    expect(removed).toBe(5);
  });
});

describe("daemon/lock PID reuse detection", () => {
  it("replaces a stale lock when OS processStartTime proves PID reuse without reboot", () => {
    const file = path.join(tmp(), "daemon.lock");
    const recordedStart = Date.now() - 3_600_000;
    const reusedStart = Date.now() - 5_000;
    writeFileSync(file, JSON.stringify({ pid: process.ppid, startedAt: new Date(recordedStart).toISOString(), processStartedAt: recordedStart }));
    const lock = acquireLock(file, isAlive, Date.now() - 86_400_000, () => reusedStart);
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
    lock.release();
    expect(existsSync(file)).toBe(false);
  });

  it("still refuses when processStartTime matches the recorded owner", () => {
    const file = path.join(tmp(), "daemon.lock");
    const started = Date.now() - 10_000;
    writeFileSync(file, JSON.stringify({ pid: process.ppid, startedAt: new Date(started).toISOString(), processStartedAt: started }));
    expect(() => acquireLock(file, isAlive, Date.now() - 86_400_000, () => started + 500)).toThrow(LockHeldError);
  });
});

describe("daemon/windows-hide exec support", () => {
  it("wraps exec and handles (cmd, undefined, cb) without misplacing options", async () => {
    const calls: unknown[][] = [];
    const cb = () => {};
    const execFake = Object.assign(
      (...args: unknown[]) => calls.push(args),
      { [promisify.custom]: async (...args: unknown[]) => ({ args }) },
    );
    const cp: Record<string, unknown> = { exec: execFake };
    const undo = installWindowsHide(cp);
    try {
      (cp.exec as Function)("echo hi", cb);
      (cp.exec as Function)("echo hi", undefined, cb);
      expect(calls).toEqual([
        ["echo hi", { windowsHide: true }, cb],
        ["echo hi", { windowsHide: true }, cb],
      ]);
      expect(await promisify(cp.exec as Function)("echo hi")).toEqual({ args: ["echo hi", { windowsHide: true }] });
      expect(withWindowsHide(["echo hi", undefined, cb], false)).toEqual(["echo hi", { windowsHide: true }, cb]);
    } finally {
      undo();
    }
  });
});

describe("cli/service security hardening", () => {
  it("rejects Windows cmd injection via double quotes or newlines and escapes %", () => {
    expect(() =>
      renderService({
        repoRoot: "C:\\pimon",
        home: 'C:\\Users\\a"&calc&rem ',
        nodePath: "C:\\node.exe",
        platform: "win32",
      }),
    ).toThrow(/double quotes/i);
    expect(() =>
      renderService({
        repoRoot: "C:\\pimon",
        home: "C:\\home\r\ncalc",
        nodePath: "C:\\node.exe",
        platform: "win32",
      }),
    ).toThrow(/newlines/i);

    const win = renderService({
      repoRoot: "C:\\100%dir",
      home: "C:\\home\\%USER%",
      nodePath: "C:\\node.exe",
      platform: "win32",
    });
    expect(win.content).toContain('set "PIMON_HOME=C:\\home\\%%USER%%"');
    expect(win.content).toContain('cd /d "C:\\100%%dir"');
  });

  it("rejects newlines in systemd values and doubles $ in ExecStart", () => {
    expect(() => quoteSystemd("a\nExecStartPre=/bin/evil")).toThrow(/newlines/i);
    const unit = renderService({
      repoRoot: "/opt/$pimon",
      home: "/home/u/.pimon",
      nodePath: "/usr/bin/node",
      platform: "linux",
    });
    expect(unit.content).toContain(`ExecStart="/usr/bin/node" --import tsx ${quoteSystemd(path.join("/opt/$pimon", "daemon", "main.ts")).replace(/\$/g, () => "$$")}`);
  });
});

describe("host/process-sweep safety", () => {
  it("returns null from parseProcStatPgid when closing paren is missing", () => {
    expect(parseProcStatPgid("malformed stat without paren")).toBeNull();
  });

  it("never kills the daemon's own process group on Linux/Unix", async () => {
    const killed: number[] = [];
    const ended = await endGroups(
      [
        { pid: 101, pgid: 500, run: "old", agent: null },
        { pid: 201, pgid: 600, run: "old", agent: null },
      ],
      1,
      {
        platform: "linux",
        exec: () => "",
        kill: (pid) => killed.push(pid),
        now: Date.now,
        selfPid: 999,
        selfPgid: 500,
      },
    );
    expect(ended).toEqual([600]);
    expect(killed).toEqual([-600, -600]);
  });
});
