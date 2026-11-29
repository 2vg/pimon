// One daemon per home: a lock file holding the owner's pid. Created atomically with its content
// (written to a temp file, then hard-linked into place, which fails if the lock exists), so a reader
// never sees a half-written lock. Works the same on Linux, macOS and Windows (NTFS hard links); on
// file systems without hard links (FAT, exFAT) it falls back to an exclusive create.
import { spawnSync } from "node:child_process";
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";

export interface LockOwner {
  pid: number;
  startedAt: string;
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
 * macOS/BSD: `ps -o lstart=`; Windows: Get-Process (slow, ~1 s: only for `stop --force`).
 */
export function processStartTime(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22; the comm field before it may hold spaces and parens.
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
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
 * pid 1 again) and one taken before the machine last booted (its pid may now be someone else's).
 */
export function acquireLock(
  file: string,
  alive: (pid: number) => boolean = isAlive,
  bootedAt: number = bootTime(),
): { release(): void } {
  const mine: LockOwner = { pid: process.pid, startedAt: new Date().toISOString() };
  const text = JSON.stringify(mine);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        createExclusive(tmp, file, text);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 2) throw error;
      }
      const owner = ownerOf(file);
      const beforeBoot = Date.parse(owner?.startedAt ?? "") < bootedAt - BOOT_SLACK_MS;
      if (owner && owner.pid !== process.pid && !beforeBoot && alive(owner.pid)) throw new LockHeldError(file, owner);
      // shortcut: two daemons replacing the same stale lock at the same instant can both win; the
      // port bind that follows still stops the second. Upgrade to rename-and-verify if that matters.
      rmSync(file, { force: true });
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  return {
    release() {
      // Only our own: never remove a lock a later daemon took over.
      try {
        if (readFileSync(file, "utf8") === text) rmSync(file, { force: true });
      } catch {
        // Already gone.
      }
    },
  };
}
