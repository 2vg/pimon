// One daemon per home: a lock file holding the owner's pid. Created atomically with its content
// (written to a temp file, then hard-linked into place, which fails if the lock exists), so a reader
// never sees a half-written lock. Works the same on Linux, macOS and Windows (NTFS hard links); on
// file systems without hard links (FAT, exFAT) it falls back to an exclusive create.
import { spawnSync } from "node:child_process";
import { linkSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";

export interface LockOwner {
  pid: number;
  startedAt: string;
  /** Owner process start time (epoch ms) recorded at lock creation, used to detect PID reuse without reboot. */
  processStartedAt?: number;
}

/** `process.kill(pid, 0)`: EPERM means it exists (another user's), ESRCH that it is gone. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The lock's owner; null when the lock is gone or its content is not a lock (torn, corrupt). Other
 * read errors (EBUSY, EACCES: an antivirus scan, a permission problem) throw: they say nothing about
 * the owner, and taking the lock over on them could start a second daemon.
 */
function ownerOf(file: string): LockOwner | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const owner = JSON.parse(text) as LockOwner;
    return Number.isInteger(owner?.pid) && owner.pid > 0 ? owner : null;
  } catch {
    return null;
  }
}

/**
 * When `pid` started (epoch ms, about a second's precision), as the OS reports it; null when it is
 * gone or the OS cannot be asked. Linux: /proc/<pid>/stat (clock ticks since boot, USER_HZ 100);
 * macOS/BSD: `ps -o lstart=`; Windows: Get-Process (slow, ~1 s: only called on lock conflict or `stop --force`).
 */
export function processStartTime(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22; the comm field before it may hold spaces and parens.
      const close = stat.lastIndexOf(")");
      if (close < 0) return null;
      const ticks = Number(stat.slice(close + 2).split(" ")[19]);
      return Number.isFinite(ticks) ? bootTime() + ticks * 10 : null;
    }
    const [file, args] =
      process.platform === "win32"
        ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `([DateTimeOffset](Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`]]
        : ["ps", ["-o", "lstart=", "-p", String(pid)]];
    const result = spawnSync(file, args, { encoding: "utf8", timeout: 15_000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
    const text = result.status === 0 ? result.stdout.trim() : "";
    const at = process.platform === "win32" ? Number(text) : Date.parse(text);
    return text && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/** When the machine booted (epoch ms). */
export function bootTime(): number {
  return Date.now() - os.uptime() * 1000;
}

/** Slack for the boot time computed from the uptime (whole seconds, clock adjustments). */
const BOOT_SLACK_MS = 60_000;
/** Tolerance between recorded `processStartedAt` and OS-reported process start time (whole seconds, clock skew). */
const PROCESS_START_SLACK_MS = 10_000;
/** Abandoned reclaim-guard files older than this are dropped automatically. */
const RECLAIM_STALE_MS = 10_000;

/** Creates `file` holding `text`, failing with EEXIST if it exists. */
function createExclusive(tmp: string, file: string, text: string): void {
  try {
    linkSync(tmp, file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw error;
    // No hard links here: an exclusive create (a reader may briefly see it empty, which reads as stale).
    writeFileSync(file, text, { flag: "wx" });
  }
}

/**
 * Serializes stale-lock removal across concurrent starters using a short-lived exclusive guard file,
 * so two starters racing to replace the same stale lock cannot delete each other's fresh lock.
 */
function withReclaimGuard<T>(file: string, fn: () => T): T | undefined {
  const guard = `${file}.reclaim`;
  for (let i = 0; i < 2; i += 1) {
    try {
      writeFileSync(guard, String(process.pid), { flag: "wx" });
      try {
        return fn();
      } finally {
        rmSync(guard, { force: true, maxRetries: 3, retryDelay: 25 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(guard).mtimeMs > RECLAIM_STALE_MS) {
          rmSync(guard, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

export class LockHeldError extends Error {
  readonly file: string;
  readonly owner: LockOwner;

  constructor(file: string, owner: LockOwner) {
    super(`Another daemon (pid ${owner.pid}, started ${owner.startedAt}) holds ${file}`);
    this.file = file;
    this.owner = owner;
  }
}

/**
 * Takes the lock or throws `LockHeldError`. A lock whose owner is gone (or whose content is not a
 * lock) is stale and replaced. So is a lock naming this very pid (in a container the daemon is often
 * pid 1 again), one taken before the machine last booted, or one whose recorded `processStartedAt`
 * does not match the current process running under that pid (PID reuse without reboot).
 */
export function acquireLock(
  file: string,
  alive: (pid: number) => boolean = isAlive,
  bootedAt: number = bootTime(),
  startTimeOf: (pid: number) => number | null = processStartTime,
): { release(): void } {
  const mine: LockOwner = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    processStartedAt: Math.round(Date.now() - process.uptime() * 1000),
  };
  const text = JSON.stringify(mine);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        createExclusive(tmp, file, text);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 3) throw error;
      }
      const owner = ownerOf(file);
      if (isLockHeld(owner, alive, bootedAt, startTimeOf)) throw new LockHeldError(file, owner!);
      // Re-verify inside the reclaim guard so a concurrent starter that already acquired the lock is never unlinked.
      withReclaimGuard(file, () => {
        const current = ownerOf(file);
        if (isLockHeld(current, alive, bootedAt, startTimeOf)) throw new LockHeldError(file, current!);
        rmSync(file, { force: true, maxRetries: 3, retryDelay: 25 });
      });
    }
  } finally {
    rmSync(tmp, { force: true, maxRetries: 3, retryDelay: 25 });
  }
  return {
    release() {
      // Only our own: never remove a lock a later daemon took over.
      try {
        if (readFileSync(file, "utf8") === text) rmSync(file, { force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Already gone.
      }
    },
  };
}

function isLockHeld(
  owner: LockOwner | null,
  alive: (pid: number) => boolean,
  bootedAt: number,
  startTimeOf: (pid: number) => number | null,
): boolean {
  if (!owner || owner.pid === process.pid) return false;
  const beforeBoot = Date.parse(owner.startedAt ?? "") < bootedAt - BOOT_SLACK_MS;
  if (beforeBoot || !alive(owner.pid)) return false;
  if (typeof owner.processStartedAt === "number" && Number.isFinite(owner.processStartedAt)) {
    const actual = startTimeOf(owner.pid);
    if (actual !== null && Math.abs(actual - owner.processStartedAt) > PROCESS_START_SLACK_MS) return false;
  }
  return true;
}
