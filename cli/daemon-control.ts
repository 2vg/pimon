// Daemon lifecycle commands for the pimon CLI: init, start, stop, status, logs, and lock-file inspection.
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bootTime, isAlive, processStartTime } from "../daemon/lock.ts";
import { REPO_ROOT } from "../daemon/plugin-resolve.ts";
import { connectLocal, parsePort, readLocalConnection } from "../sdk/client-node.ts";
import { boolFlag, numFlag, portFlag, readTailLines, strFlag } from "./args.ts";

/** Slack between a process's start as the OS reports it and the lock's `startedAt`. */
const START_SLACK_MS = 10_000;
/** Longer than the daemon's own 15 s forced shutdown. */
const STOP_WAIT_MS = 17_000;

export function readLockOwner(home: string): { pid: number; startedAt?: string } | null {
  const lockFile = path.join(home, "daemon.lock");
  if (!existsSync(lockFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number; startedAt?: string };
    return typeof parsed.pid === "number" ? { pid: parsed.pid, ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}) } : null;
  } catch {
    return null;
  }
}

export function readLockPid(home: string): number | null {
  return readLockOwner(home)?.pid ?? null;
}

/**
 * Whether the lock still describes a live daemon. "stale": the lock predates the last boot, its pid is
 * gone, or the process running under it started after the lock was taken (another program reused the
 * pid). "unknown": alive, but the OS would not say when it started.
 */
export function lockOwnerState(owner: { pid: number; startedAt?: string }): "ours" | "stale" | "unknown" {
  const started = Date.parse(owner.startedAt ?? "");
  if (!Number.isFinite(started) || started < bootTime() - 60_000) return "stale";
  if (!isAlive(owner.pid)) return "stale";
  const processStarted = processStartTime(owner.pid);
  if (processStarted === null) return "unknown";
  return processStarted <= started + START_SLACK_MS ? "ours" : "stale";
}

/** POSIX: the home is the owner's alone (0700), and so is the token (0600). */
export function secureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  chmodSync(home, 0o700);
  const token = path.join(home, "token");
  if (existsSync(token)) chmodSync(token, 0o600);
}

export async function waitForHealth(home: string, host: string | undefined, port: number | undefined, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const client = connectLocal({ home, host, port, timeoutMs: 1_500 });
      await client.health({ timeoutMs: 1_500 });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`Daemon did not become ready within ${timeoutMs}ms. Check ${path.join(home, "logs", "daemon.log")}`);
}

export async function waitForExit(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      return true;
    }
  }
  return false;
}

export async function cmdInit(home: string, flags: Record<string, string | boolean>): Promise<void> {
  secureHome(home);
  const settingsPath = path.join(home, "settings.json");
  const existing = existsSync(settingsPath) ? (JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>) : {};
  const rawPort = strFlag(flags, "port");
  const port = rawPort === undefined ? undefined : parsePort(rawPort, "--port");
  const host = strFlag(flags, "host");
  const nodeName = strFlag(flags, "name");
  const pluginsCsv = strFlag(flags, "plugins");

  if (port !== undefined) existing.port = port;
  if (host) existing.host = host;
  if (nodeName) existing.nodeName = nodeName;
  if (pluginsCsv !== undefined) {
    existing.plugins = pluginsCsv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (!Array.isArray(existing.plugins)) {
    existing.plugins = [];
  }

  writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  if (boolFlag(flags, "json")) {
    console.log(JSON.stringify({ home, settingsPath, settings: existing }, null, 2));
  } else {
    console.log(`Initialized pimon home: ${home}`);
    console.log(`Settings: ${settingsPath}`);
    console.log(`Next: pimon start -d   (add plugins with: pimon plugin add <path-or-package>)`);
  }
}

export async function cmdStart(home: string, flags: Record<string, string | boolean>): Promise<void> {
  secureHome(home);
  const port = portFlag(flags);
  const host = strFlag(flags, "host");
  const pluginsCsv = strFlag(flags, "plugins");
  const detached = boolFlag(flags, "daemon");

  // Already up: say so instead of spawning a second daemon that only fails on the lock.
  let running: { pid: number } | null = null;
  try {
    running = await connectLocal({ home, host, port, timeoutMs: 1_500 }).health({ timeoutMs: 1_500 });
  } catch {
    // No token yet, or nothing answering: not running.
  }
  if (running) {
    const url = readLocalConnection({ home, host, port }).baseUrl;
    if (boolFlag(flags, "json")) console.log(JSON.stringify({ alreadyRunning: true, pid: running.pid, url }, null, 2));
    else console.log(`pimon is already running (pid ${running.pid}) at ${url}`);
    return;
  }

  const env: NodeJS.ProcessEnv = { ...process.env, PIMON_HOME: home };
  if (port !== undefined) env.PIMON_PORT = String(port);
  if (host) env.PIMON_HOST = host;
  if (boolFlag(flags, "allow-remote")) env.PIMON_ALLOW_REMOTE = "1";
  if (pluginsCsv) {
    env.PIMON_PLUGINS = JSON.stringify(
      pluginsCsv
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }

  const entry = path.join(REPO_ROOT, "daemon", "main.ts");
  // Node needs tsx for .ts plugins under node_modules (no type stripping there); Bun runs them itself.
  const daemonArgs = process.versions.bun ? [entry] : ["--import", "tsx", entry];
  if (detached) {
    // stderr to a file, not a pipe: the daemon outlives this process. It holds what the daemon
    // printed before its own log existed (bad settings, a refused bind).
    mkdirSync(path.join(home, "logs"), { recursive: true });
    const stderrFile = path.join(home, "logs", "start-stderr.log");
    const stderrFd = openSync(stderrFile, "w");
    const child = spawn(process.execPath, daemonArgs, {
      cwd: REPO_ROOT,
      env,
      detached: true,
      stdio: ["ignore", "ignore", stderrFd],
      windowsHide: true,
    });
    closeSync(stderrFd);
    child.unref();
    let onExit: ((code: number | null) => void) | undefined;
    let onError: ((err: Error) => void) | undefined;
    const exited = new Promise<never>((_, reject) => {
      onExit = (code) => {
        const stderr = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8").trim() : "";
        reject(new Error(`Daemon exited during start (code ${code ?? "?"})${stderr ? `:\n${stderr.split(/\r?\n/).slice(-15).join("\n")}` : ""}\nSee ${path.join(home, "logs", "daemon.log")}`));
      };
      onError = (err) => reject(new Error(`Failed to spawn daemon: ${err.message}`));
      child.once("exit", onExit);
      child.once("error", onError);
    });
    try {
      await Promise.race([waitForHealth(home, host, port), exited]);
    } finally {
      if (onExit) child.off("exit", onExit);
      if (onError) child.off("error", onError);
    }
    const conn = readLocalConnection({ home, host, port });
    const client = connectLocal({ home, host, port });
    const node = await client.node();
    if (boolFlag(flags, "json")) {
      console.log(JSON.stringify({ pid: child.pid, url: conn.baseUrl, node }, null, 2));
    } else {
      console.log(`pimon started (pid ${child.pid}) at ${conn.baseUrl}`);
      console.log(`  node:    ${node.name} (${node.id})`);
      console.log(`  plugins: ${node.plugins.length ? node.plugins.join(", ") : "none"}`);
    }
    return;
  }

  // Foreground mode: inherit stdio and forward exit code.
  const child = spawn(process.execPath, daemonArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const forward = (sig: NodeJS.Signals) => {
    // Windows has no signals: kill() terminates at once, skipping the daemon's shutdown. The child
    // shares the console and got the Ctrl+C itself; ask it to stop too (a refused connection only
    // means it is already closing) and end it only if it is still there after its own forced shutdown.
    if (process.platform === "win32") {
      try {
        void connectLocal({ home, host, port, timeoutMs: 3_000 })
          .shutdown()
          .catch(() => undefined);
      } catch {
        // No token yet (still starting) or unreadable settings: nothing to ask.
      }
      forceTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, STOP_WAIT_MS);
      forceTimer.unref();
      return;
    }
    try {
      child.kill(sig);
    } catch {
      // Already gone.
    }
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  // Ended by a signal (no exit code): a failure, not a clean exit.
  const code = await new Promise<number>((resolve) => child.once("exit", (c) => resolve(c ?? 1)));
  process.exit(code);
}

export async function cmdStop(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const port = portFlag(flags);
  const host = strFlag(flags, "host");
  const owner = readLockOwner(home);
  const pid = owner?.pid ?? null;
  let requestedShutdown = false;
  let shutdownError: unknown;

  try {
    const client = connectLocal({ home, host, port, timeoutMs: 3_000 });
    await client.shutdown();
    requestedShutdown = true;
  } catch (error) {
    // Not answering (not running, or hung): the lock's pid below decides, and --force may kill it.
    shutdownError = error;
  }

  if (owner) {
    const exited = await waitForExit(owner.pid, requestedShutdown ? STOP_WAIT_MS : 500);
    // Only the daemon the lock names: the pid may now be another program's (a reboot, a reused pid).
    const state = exited ? "stale" : lockOwnerState(owner);
    if (!exited && state === "stale") {
      const message = `pimon is not running (stale lock: pid ${owner.pid} is not this home's daemon). Nothing was killed; remove ${path.join(home, "daemon.lock")} if it stays.`;
      if (boolFlag(flags, "json")) console.log(JSON.stringify({ stopped: false, staleLock: true, pid: owner.pid }));
      else console.log(message);
      return;
    }
    if (!exited && boolFlag(flags, "force")) {
      // Never kill on a guess.
      if (state === "unknown") throw new Error(`Cannot tell whether pid ${owner.pid} is this home's daemon (its start time is unknown); not killing it`);
      try {
        process.kill(owner.pid, "SIGKILL");
      } catch {
        // Exited meanwhile.
      }
      const killed = await waitForExit(owner.pid, 3_000);
      if (!killed) throw new Error(`Daemon (pid ${owner.pid}) did not exit even after SIGKILL`);
    } else if (!exited) {
      const why = shutdownError instanceof Error ? ` (shutdown request failed: ${shutdownError.message})` : "";
      throw new Error(`Daemon (pid ${owner.pid}) did not exit in time${why}; retry with --force`);
    }
  } else if (!requestedShutdown) {
    if (boolFlag(flags, "json")) console.log(JSON.stringify({ stopped: false, running: false }));
    else console.log("pimon is not running.");
    return;
  }

  if (boolFlag(flags, "json")) console.log(JSON.stringify({ stopped: true, pid }));
  else console.log(`pimon stopped${pid ? ` (pid ${pid})` : ""}.`);
}

export async function cmdStatus(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const port = portFlag(flags);
  const host = strFlag(flags, "host");
  try {
    const conn = readLocalConnection({ home, host, port });
    const client = connectLocal({ home, host, port, timeoutMs: 3_000 });
    const [health, node, peers] = await Promise.all([client.health(), client.node(), client.peers.list()]);
    if (boolFlag(flags, "json")) {
      console.log(JSON.stringify({ running: true, url: conn.baseUrl, node, health, peers }, null, 2));
      return;
    }
    console.log(`pimon: RUNNING (${conn.baseUrl})`);
    console.log(`  home:        ${conn.home}`);
    console.log(`  node:        ${node.name} (${node.id}) | sdk ${node.sdkVersion}`);
    console.log(`  pid/uptime:  pid ${health.pid}, uptime ${health.uptimeS}s, rss ${health.rssMb}MB`);
    console.log(`  agents:      ${health.active} active (${health.running} running, ${health.liveSessions} live, ${health.pendingPermissions} pending perms)`);
    console.log(`  plugins:     ${node.plugins.length ? node.plugins.join(", ") : "none"}`);
    console.log(`  peers:       ${peers.length ? peers.map((p) => `${p.name}[${p.status}]`).join(", ") : "none"}`);
  } catch {
    const pid = readLockPid(home);
    if (boolFlag(flags, "json")) console.log(JSON.stringify({ running: false, home, staleLockPid: pid }));
    else console.log(`pimon: STOPPED (home: ${home}${pid ? `, stale lock pid ${pid}` : ""})`);
    process.exitCode = 1;
  }
}

export async function cmdLogs(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const rawLines = numFlag(flags, "lines");
  const lines = rawLines === undefined ? 50 : Math.floor(rawLines);
  const follow = boolFlag(flags, "follow");
  const logFile = path.join(home, "logs", "daemon.log");
  if (existsSync(logFile)) {
    for (const line of readTailLines(logFile, lines)) console.log(line);
  } else if (!follow) {
    console.log(`No log file yet at ${logFile}`);
    return;
  }
  if (!follow) return;
  const client = connectLocal({ home, host: strFlag(flags, "host"), port: portFlag(flags) });
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());
  try {
    for await (const line of client.logs.stream({ signal: ac.signal })) {
      console.log(line);
    }
  } catch (error) {
    if (!ac.signal.aborted) throw error;
  }
}
