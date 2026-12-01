// Tool processes outlive a kill -9 of the daemon: Pi's bash tool starts each command detached, in
// its own process group (Unix), and on Windows a command's children break away from the daemon's
// job. The host tags every command it starts (which host, which run, which agent); on the next start
// it finds processes left by an earlier run of the same host and ends them, so a resumed turn does
// not race the command it replaces.
//
// How leftovers are found:
//   Linux    env tags, read from /proc/<pid>/environ (exact; no registry needed).
//   macOS    `ps` cannot show another process's environment there, so each command records its
//            shell pid (= its process group) in a per-run registry file under the host's data dir;
//            `ps -A -o pid=,pgid=,etime=` tells which groups still exist and guards pid reuse.
//   Windows  the registry holds the shell's Windows pid (Git Bash: /proc/$$/winpid); a CIM process
//            list (pid, parent pid, creation time) gives its live descendants, ended with taskkill.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

export const HOME_ENV = "PIMON_HOME_ID";
export const RUN_ENV = "PIMON_RUN";
export const AGENT_ENV = "PIMON_AGENT";

export interface StaleProcess {
  pid: number;
  /** Unix: the process group to end. Windows (no groups): the registered shell's pid. */
  pgid: number;
  run: string;
  agent: string | null;
  /** Windows: the parent's pid (a `taskkill /T` on the parent already ends this one). */
  ppid?: number;
}

/** What the sweep needs from the OS; tests pass fakes. */
export interface SweepDeps {
  platform: NodeJS.Platform;
  /** Runs a program, returns its stdout; null when it could not run, timed out or failed. */
  exec(file: string, args: string[]): string | null;
  kill(pid: number, signal: NodeJS.Signals): void;
  now(): number;
  selfPid: number;
  /** Optional process group id of this daemon (auto-read from /proc on Linux when omitted). */
  selfPgid?: number;
}

export const realDeps = (): SweepDeps => ({
  platform: process.platform,
  exec(file, args) {
    const result = spawnSync(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 30_000 });
    // Partial output (a timeout, a crash) could miss leftovers; the caller then keeps the registry.
    return result.error || result.status !== 0 || typeof result.stdout !== "string" ? null : result.stdout;
  },
  kill: (pid, signal) => process.kill(pid, signal),
  now: Date.now,
  selfPid: process.pid,
});

/** The registry is how platforms without readable environments find their leftovers. */
export function usesRegistry(platform: NodeJS.Platform): boolean {
  return platform !== "linux";
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * shortcut: the current run's registry grows by one short line per command until the next start
 * clears it; rotate it if a single run ever handles millions of commands.
 *
 * The command as the host runs it: on registry platforms, prefixed with a line that records the
 * shell's pid, the start time and the agent. Silent if the write fails; the command runs either way.
 */
export function tagCommand(
  command: string,
  tag: { registryDir: string; runId: string; agentId: string; platform?: NodeJS.Platform; now?: number },
): string {
  const platform = tag.platform ?? process.platform;
  if (!usesRegistry(platform)) return command;
  const file = (platform === "win32" ? path.win32 : path.posix).join(tag.registryDir, `${tag.runId}.pids`);
  // Git Bash takes C:/... paths; backslashes would be escapes to it.
  const target = shellQuote(platform === "win32" ? file.replace(/\\/g, "/") : file);
  const seconds = Math.floor((tag.now ?? Date.now()) / 1000);
  const agent = /^[\w.-]+$/.test(tag.agentId) ? tag.agentId : "?";
  const record =
    platform === "win32"
      ? // winpid has no trailing newline, so `read` fails at EOF though it set the value: test the value.
        `{ read -r __pimon_pid < /proc/$$/winpid; [ -n "$__pimon_pid" ] && printf '%s ${seconds} ${agent}\\n' "$__pimon_pid" >> ${target}; unset __pimon_pid; } 2>/dev/null || true`
      : `{ printf '%s ${seconds} ${agent}\\n' "$$" >> ${target}; } 2>/dev/null || true`;
  return `${record}\n${command}`;
}

/** Creates the registry directory (the shell only appends to a file in it). */
export function prepareRegistry(registryDir: string): void {
  mkdirSync(registryDir, { recursive: true });
}

interface RegistryEntry {
  pid: number;
  /** Epoch ms the command started. */
  startedAt: number;
  run: string;
  agent: string | null;
}

/** Every entry an earlier run (not `currentRun`) recorded. */
export function readRegistry(registryDir: string, currentRun: string): RegistryEntry[] {
  let names: string[];
  try {
    names = readdirSync(registryDir);
  } catch {
    return [];
  }
  const entries: RegistryEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".pids")) continue;
    const run = name.slice(0, -".pids".length);
    if (run === currentRun) continue;
    let text = "";
    try {
      text = readFileSync(path.join(registryDir, name), "utf8");
    } catch {
      continue;
    }
    // A line torn by the crash simply fails to parse.
    for (const line of text.split("\n")) {
      const [pid, seconds, agent] = line.trim().split(/\s+/);
      if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(seconds ?? "")) continue;
      entries.push({ pid: Number(pid), startedAt: Number(seconds) * 1000, run, agent: agent && agent !== "?" ? agent : null });
    }
  }
  return entries;
}

/** Drops the registries of earlier runs (after their leftovers were ended). */
export function clearRegistry(registryDir: string, currentRun: string): void {
  try {
    for (const name of readdirSync(registryDir)) {
      if (name.endsWith(".pids") && name !== `${currentRun}.pids`) rmSync(path.join(registryDir, name), { force: true });
    }
  } catch {
    // No registry yet.
  }
}

/** For tests: appends one registry line as a tagged shell would. */
export function recordForTest(registryDir: string, run: string, pid: number, startedAt: number, agent = "?"): void {
  prepareRegistry(registryDir);
  appendFileSync(path.join(registryDir, `${run}.pids`), `${pid} ${Math.floor(startedAt / 1000)} ${agent}\n`);
}

// ---------------------------------------------------------------- Linux

function environOf(pid: number): Map<string, string> | null {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    const env = new Map<string, string>();
    for (const entry of raw.split("\0")) {
      const at = entry.indexOf("=");
      if (at > 0) env.set(entry.slice(0, at), entry.slice(at + 1));
    }
    return env;
  } catch {
    return null;
  }
}

/** The pgid field of /proc/<pid>/stat (the comm field may hold spaces and parens). */
export function parseProcStatPgid(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(" ");
  const pgid = Number(fields[2]);
  return Number.isInteger(pgid) ? pgid : null;
}

function readLinuxPgid(pid: number): number | null {
  try {
    return parseProcStatPgid(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

function findStaleLinux(homeId: string, currentRun: string, selfPid: number, selfPgid?: number): StaleProcess[] {
  const ownGroup = selfPgid ?? readLinuxPgid(selfPid);
  const found: StaleProcess[] = [];
  for (const name of readdirSync("/proc")) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === selfPid) continue;
    const env = environOf(pid);
    if (!env || env.get(HOME_ENV) !== homeId) continue;
    const run = env.get(RUN_ENV);
    if (!run || run === currentRun) continue;
    const pgid = readLinuxPgid(pid);
    if (pgid === null || pgid === ownGroup) continue;
    found.push({ pid, pgid, run, agent: env.get(AGENT_ENV) ?? null });
  }
  return found;
}

// ---------------------------------------------------------------- macOS (and other Unix)

/** `ps` elapsed time, `[[dd-]hh:]mm:ss`, in seconds. */
export function parseEtime(etime: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!match) return null;
  const [, days = "0", hours = "0", minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

export interface PsRow {
  pid: number;
  pgid: number;
  /** Epoch ms (second resolution). */
  startedAt: number;
}

/** Rows of `ps -A -o pid=,pgid=,etime=`. */
export function parsePs(output: string, now: number): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of output.split("\n")) {
    const [pid, pgid, etime] = line.trim().split(/\s+/);
    const elapsed = parseEtime(etime ?? "");
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(pgid ?? "") || elapsed === null) continue;
    rows.push({ pid: Number(pid), pgid: Number(pgid), startedAt: now - elapsed * 1000 });
  }
  return rows;
}

/** Slack between the recorded start and what `ps` reports (whole seconds, clock steps). */
const START_SLACK_MS = 5_000;

/** Registered groups that still have processes, minus the daemon's own group. */
export function staleGroups(entries: RegistryEntry[], rows: PsRow[], selfPid: number): StaleProcess[] {
  const byPgid = new Map<number, PsRow[]>();
  let selfGroup: number | undefined;
  for (const row of rows) {
    if (row.pid === selfPid) selfGroup = row.pgid;
    let list = byPgid.get(row.pgid);
    if (!list) {
      list = [];
      byPgid.set(row.pgid, list);
    }
    list.push(row);
  }
  const found: StaleProcess[] = [];
  for (const entry of entries) {
    const pgid = entry.pid;
    if (pgid <= 1 || pgid === selfPid || pgid === selfGroup) continue;
    const members = byPgid.get(pgid);
    if (!members || members.length === 0) continue;
    // Pid reuse guard: a live leader must have started with the recorded command; members of a
    // group whose leader exited must all have started after it.
    const leader = members.find((r) => r.pid === pgid);
    const ours = leader
      ? Math.abs(leader.startedAt - entry.startedAt) <= START_SLACK_MS
      : members.every((r) => r.startedAt >= entry.startedAt - START_SLACK_MS);
    if (!ours) continue;
    for (const member of members) found.push({ pid: member.pid, pgid, run: entry.run, agent: entry.agent });
  }
  return found;
}

// ---------------------------------------------------------------- Windows

export interface WinProcess {
  pid: number;
  ppid: number;
  /** Epoch ms. */
  createdAt: number;
}

const CIM_SCRIPT =
  "Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2}' -f " +
  "$_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";

/** Lines of `<pid> <ppid> <createdMs>` from CIM_SCRIPT. */
export function parseWinProcesses(output: string): WinProcess[] {
  const rows: WinProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [pid, ppid, created] = line.trim().split(/\s+/);
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(ppid ?? "") || !/^\d+$/.test(created ?? "")) continue;
    rows.push({ pid: Number(pid), ppid: Number(ppid), createdAt: Number(created) });
  }
  return rows;
}

/**
 * Each registered shell (if still alive and really ours) and every live descendant. A dead
 * shell's children keep its pid as their parent id, so they are still found; a child must be
 * younger than its parent (Windows reuses pids, and parent ids are never updated).
 */
export function staleTrees(entries: RegistryEntry[], rows: WinProcess[], selfPid: number): StaleProcess[] {
  const byPid = new Map<number, WinProcess>();
  const children = new Map<number, WinProcess[]>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    let list = children.get(row.ppid);
    if (!list) {
      list = [];
      children.set(row.ppid, list);
    }
    list.push(row);
  }
  // The daemon and its ancestors (an old run's shell may have started this daemon) are never ended,
  // and the walk never descends through them, so the daemon's own children are safe too.
  const protectedPids = new Set<number>();
  for (let pid: number | undefined = selfPid; pid !== undefined && pid > 0 && !protectedPids.has(pid); ) {
    protectedPids.add(pid);
    pid = byPid.get(pid)?.ppid;
  }
  const found: StaleProcess[] = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    if (protectedPids.has(entry.pid)) continue;
    const root = byPid.get(entry.pid);
    const rootIsOurs = root !== undefined && Math.abs(root.createdAt - entry.startedAt) <= START_SLACK_MS;
    // A live process under the shell's pid that started at another time is someone else's.
    if (root && !rootIsOurs) continue;
    const add = (row: WinProcess): boolean => {
      if (seen.has(row.pid) || protectedPids.has(row.pid)) return false;
      seen.add(row.pid);
      found.push({ pid: row.pid, pgid: entry.pid, run: entry.run, agent: entry.agent, ppid: row.ppid });
      return true;
    };
    if (root) add(root);
    const queue: Array<{ pid: number; createdAt: number }> = [{ pid: entry.pid, createdAt: root?.createdAt ?? entry.startedAt - START_SLACK_MS }];
    for (let head = 0; head < queue.length; head += 1) {
      const parent = queue[head]!;
      for (const child of children.get(parent.pid) ?? []) {
        if (child.createdAt < parent.createdAt) continue;
        if (add(child)) queue.push(child);
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------- find and end

/**
 * Processes tagged with this host's id by a run other than `currentRun`; null when the process list
 * could not be read (the registry must then be kept for the next start).
 */
export function findStale(
  homeId: string,
  currentRun: string,
  registryDir?: string,
  deps: SweepDeps = realDeps(),
): StaleProcess[] | null {
  if (deps.platform === "linux") return findStaleLinux(homeId, currentRun, deps.selfPid, deps.selfPgid);
  if (!registryDir) return [];
  const entries = readRegistry(registryDir, currentRun);
  if (entries.length === 0) return [];
  if (deps.platform === "win32") {
    const output = deps.exec(powershell(), ["-NoProfile", "-NonInteractive", "-Command", CIM_SCRIPT]);
    return output === null ? null : staleTrees(entries, parseWinProcesses(output), deps.selfPid);
  }
  const output = deps.exec("ps", ["-A", "-o", "pid=,pgid=,etime="]);
  return output === null ? null : staleGroups(entries, parsePs(output, deps.now()), deps.selfPid);
}

/** A system program by full path (not whatever a planted file of that name in the cwd or PATH is). */
function system32(...parts: string[]): string {
  return process.env.SystemRoot ? path.win32.join(process.env.SystemRoot, "System32", ...parts) : parts[parts.length - 1]!;
}
const powershell = () => system32("WindowsPowerShell", "v1.0", "powershell.exe");
const taskkill = () => system32("taskkill.exe");

/**
 * Ends what `findStale` found. Unix: the process groups (TERM, then KILL for what is left after
 * `graceMs`). Windows: `taskkill /F /T` on each process (a dead shell leaves no tree to walk).
 * Returns the groups (Windows: registered shells) that were signalled.
 */
export async function endGroups(stale: StaleProcess[], graceMs = 500, deps: SweepDeps = realDeps()): Promise<number[]> {
  if (deps.platform === "win32") {
    const ended = new Set<number>();
    // Parents come before their children in `stale`; a tree already ended takes its children along.
    const gone = new Set<number>();
    for (const p of stale) {
      if (p.pid === deps.selfPid) continue;
      if (p.ppid !== undefined && gone.has(p.ppid)) {
        gone.add(p.pid);
        continue;
      }
      if (deps.exec(taskkill(), ["/F", "/T", "/PID", String(p.pid)]) === null) continue;
      gone.add(p.pid);
      ended.add(p.pgid);
    }
    return [...ended];
  }
  const ownGroup = deps.selfPgid ?? (deps.platform === "linux" ? readLinuxPgid(deps.selfPid) : null);
  const groups = [...new Set(stale.map((p) => p.pgid))].filter(
    (pgid) => pgid > 1 && pgid !== deps.selfPid && pgid !== ownGroup,
  );
  const signal = (pgid: number, sig: NodeJS.Signals) => {
    try {
      deps.kill(-pgid, sig);
      return true;
    } catch {
      return false;
    }
  };
  const signalled = groups.filter((pgid) => signal(pgid, "SIGTERM"));
  if (signalled.length > 0) await new Promise((resolve) => setTimeout(resolve, graceMs));
  for (const pgid of signalled) signal(pgid, "SIGKILL");
  return signalled;
}

/**
 * Finds and ends what an earlier run left running, then drops that run's registry. Null when the
 * process list could not be read: the registry is kept, so the next start tries again.
 */
export async function sweepLeftovers(
  homeId: string,
  currentRun: string,
  registryDir: string,
  deps: SweepDeps = realDeps(),
): Promise<{ stale: StaleProcess[]; ended: number[] } | null> {
  const stale = findStale(homeId, currentRun, registryDir, deps);
  if (stale === null) return null;
  const ended = await endGroups(stale, 500, deps);
  if (stale.length === 0 || ended.length > 0) clearRegistry(registryDir, currentRun);
  return { stale, ended };
}
