import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireLock, bootTime, isAlive, LockHeldError, processStartTime } from "../../daemon/lock.ts";

/** Set to an errno code to make hard links fail like on FAT / exFAT. */
let linkFailure: string | null = null;
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      if (linkFailure) throw Object.assign(new Error(linkFailure), { code: linkFailure });
      return fs.linkSync(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function lockFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-lock-"));
  dirs.push(dir);
  return path.join(dir, "daemon.lock");
}

describe("single-instance lock", () => {
  it("takes a free lock with this pid, and releases it", () => {
    const file = lockFile();
    const lock = acquireLock(file);
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
    lock.release();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
  });

  it("refuses while another live daemon holds it, and leaves that lock alone", () => {
    const file = lockFile();
    const other = { pid: process.ppid, startedAt: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(other));
    expect(() => acquireLock(file)).toThrow(LockHeldError);
    expect(() => acquireLock(file)).toThrow(`pid ${process.ppid}`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(other);
  });

  it("replaces a stale lock: a dead owner, an unreadable file, or this very pid", () => {
    const file = lockFile();
    for (const content of [JSON.stringify({ pid: 4242, startedAt: "x" }), "{torn", JSON.stringify({ pid: process.pid, startedAt: "x" })]) {
      writeFileSync(file, content);
      const lock = acquireLock(file, (pid) => pid !== 4242 && isAlive(pid));
      expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
      lock.release();
    }
  });

  it("replaces a lock taken before the last boot, though its pid is alive again", () => {
    const file = lockFile();
    const booted = Date.now() - 3_600_000;
    writeFileSync(file, JSON.stringify({ pid: process.ppid, startedAt: new Date(booted - 86_400_000).toISOString() }));
    const lock = acquireLock(file, isAlive, booted);
    expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
    lock.release();
    // Taken after the boot: held.
    writeFileSync(file, JSON.stringify({ pid: process.ppid, startedAt: new Date(booted + 1_000).toISOString() }));
    expect(() => acquireLock(file, isAlive, booted)).toThrow(LockHeldError);
    expect(bootTime()).toBeLessThan(Date.now());
  });

  it("does not take over a lock it cannot read (EBUSY, EACCES, here EISDIR)", () => {
    const file = lockFile();
    mkdirSync(file);
    expect(() => acquireLock(file)).toThrow(/EISDIR|EPERM|EACCES/);
    expect(existsSync(file)).toBe(true);
  });

  it.each(["EPERM", "ENOTSUP", "EXDEV"])("falls back to an exclusive create where hard links fail with %s", (code) => {
    const file = lockFile();
    linkFailure = code;
    try {
      const lock = acquireLock(file);
      expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
      // Still exclusive: a live owner keeps it.
      writeFileSync(file, JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
      expect(() => acquireLock(file)).toThrow(LockHeldError);
      lock.release();
    } finally {
      linkFailure = null;
    }
  });

  it("does not remove a lock a later daemon took over", () => {
    const file = lockFile();
    const lock = acquireLock(file);
    writeFileSync(file, JSON.stringify({ pid: process.ppid, startedAt: "later" }));
    lock.release();
    expect(existsSync(file)).toBe(true);
  });

  it("treats EPERM as alive and ESRCH as gone", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(2 ** 22 + 12345)).toBe(false);
    if (process.platform !== "win32" && process.getuid?.() !== 0) expect(isAlive(1)).toBe(true); // init: EPERM
  });
});

describe("processStartTime", () => {
  it("knows when this process started, and nothing about a pid that does not run", () => {
    const started = processStartTime(process.pid);
    const expected = Date.now() - process.uptime() * 1000;
    expect(started).not.toBeNull();
    expect(Math.abs(started! - expected)).toBeLessThan(5_000);
    expect(processStartTime(2 ** 22 + 12345)).toBeNull();
    expect(processStartTime(-1)).toBeNull();
  });
});
