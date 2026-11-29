// pimon CLI — lifecycle, plugins (including hot reload & watch), daemon-to-daemon peers,
// remote agent control, and OS service management.
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import {
  deriveDirName,
  isInPluginsSrc,
  parsePluginSource,
  pluginSrcDir,
  removePluginSrc,
  restorePluginSrc,
  stagePluginFromGit,
  swapPluginSrc,
  updatePluginFromGit,
  validatePluginDirName,
} from "../daemon/plugin-install.ts";
import { bootTime, isAlive, processStartTime } from "../daemon/lock.ts";
import { REPO_ROOT, resolvePluginFile } from "../daemon/plugin-resolve.ts";
import {
  type AgentEvent,
  connectLocal,
  defaultPimonHome,
  parsePort,
  type PermissionRequest,
  PimonClientError,
  readLocalConnection,
} from "../sdk/client-node.ts";
import { installService, renderService, serviceStatus, uninstallService } from "./service.ts";

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

// Flags that never take a value, so `--purge foo` keeps `foo` as a positional.
const BOOLEAN_FLAGS = new Set(["daemon", "follow", "force", "json", "disabled", "watch", "ping", "all", "no-install", "purge", "git", "help", "allow-remote"]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("-") && !BOOLEAN_FLAGS.has(key)) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const shortMap: Record<string, string> = { d: "daemon", f: "follow", n: "lines", p: "port", h: "help" };
      const key = shortMap[arg[1]!] ?? arg[1]!;
      const next = argv[i + 1];
      if ((key === "lines" || key === "port") && next && !next.startsWith("-")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = strFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for --${key}: ${raw}`);
  return n;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true" || flags[key] === "1";
}

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  console.log(fmt(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) console.log(fmt(row));
}

function printHelp(): void {
  console.log(`pimon — headless Pi AI agent daemon CLI

Usage:
  pimon <command> [subcommand] [options]

Global options:
  --home <dir>        Daemon home directory (default: $PIMON_HOME or ~/.pimon)
  --port <n>          Daemon port (default: $PIMON_PORT, settings.port, or 18720)
  --host <addr>       Bind/connect host (default: 127.0.0.1)
  --json              Machine-readable JSON output where supported

Daemon lifecycle:
  pimon init [--plugins <csv>] [--name <nodeName>]
  pimon start [-d|--daemon] [--plugins <csv>] [--allow-remote]
                      --allow-remote: required to bind a non-loopback --host (the token grants
                      full shell/file access: use TLS, a VPN or an SSH tunnel)
  pimon stop [--force]
  pimon restart [-d|--daemon]
  pimon status
  pimon logs [-n <lines>] [-f|--follow]
  pimon token         Show local connection URL & bearer token (for peer pairing)
  pimon models [--provider <id>]

Plugins (live management & hot reload):
  pimon plugin list
  pimon plugin add <path-or-package> [--options <json>] [--disabled]
                      Paths resolve against the current directory. A directory uses
                      pimon-plugin.json "entry", package.json "pimon"/"main", or plugin.ts/index.ts
  pimon plugin install <source> [--name <name>] [--ref <branch|tag|commit>] [--no-install] [--force] [--git] [--options <json>]
                      source: github:owner/repo, a git URL (https/ssh/file/git@), a *.git path,
                      or a local directory (registered in place, no copy). Git sources clone into
                      $PIMON_HOME/plugins-src/<name>; dependencies install with npm ci|install
                      --omit=dev, which runs package install scripts (skip with --no-install)
  pimon plugin update <name> [--no-install]   git pull --ff-only, refresh deps, reload
  pimon plugin remove <name> [--purge]        --purge also deletes $PIMON_HOME/plugins-src/<name>
  pimon plugin enable <name>
  pimon plugin disable <name>
  pimon plugin reload <name> [--watch]

Peers & Federation (daemon-to-daemon):
  pimon peer list [--ping]
  pimon peer add <name> <url> --token <token> | --token-env <ENV> [--bridge <topic1,topic2>]
  pimon peer remove <name>
  pimon peer ping <name>
  pimon peer agents [name]     List agents (omit name for federated view: local + enabled peers)
  pimon peer models [name]     List models (omit name for federated view: local + enabled peers)
  pimon peer rpc <name> <method> [json]

Agents (local or --peer <name>):
  pimon agent list [--peer <name>] [--all]
  pimon agent create --model <ref> [--cwd <dir>] [--title <text>] [--prompt <text>] [--mode <mode>] [--peer <name>]
  pimon agent show <id>              Info, pending permission requests, latest turn
  pimon agent watch <id>             Stream the agent's events until Ctrl+C
  pimon agent send <id> <text> [--peer <name>]
  pimon agent approve <id> <requestId> [--message <text>]
  pimon agent deny <id> <requestId> [--message <text>]
  pimon agent abort <id> [--peer <name>]
  pimon agent archive <id> [--peer <name>]

OS Service:
  pimon service print|install|uninstall|status [--allow-remote]   (--allow-remote: needed with a non-loopback --host)`);
}

function readLockOwner(home: string): { pid: number; startedAt?: string } | null {
  const lockFile = path.join(home, "daemon.lock");
  if (!existsSync(lockFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number; startedAt?: string };
    return typeof parsed.pid === "number" ? { pid: parsed.pid, ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}) } : null;
  } catch {
    return null;
  }
}

function readLockPid(home: string): number | null {
  return readLockOwner(home)?.pid ?? null;
}

/**
 * Whether the lock still describes a live daemon. "stale": the lock predates the last boot, its pid is
 * gone, or the process running under it started after the lock was taken (another program reused the
 * pid). "unknown": alive, but the OS would not say when it started.
 */
function lockOwnerState(owner: { pid: number; startedAt?: string }): "ours" | "stale" | "unknown" {
  const started = Date.parse(owner.startedAt ?? "");
  if (!Number.isFinite(started) || started < bootTime() - 60_000) return "stale";
  if (!isAlive(owner.pid)) return "stale";
  const processStarted = processStartTime(owner.pid);
  if (processStarted === null) return "unknown";
  return processStarted <= started + START_SLACK_MS ? "ours" : "stale";
}

/** Slack between a process's start as the OS reports it and the lock's `startedAt`. */
const START_SLACK_MS = 10_000;
/** Longer than the daemon's own 15 s forced shutdown. */
const STOP_WAIT_MS = 17_000;

/** POSIX: the home is the owner's alone (0700), and so is the token (0600). */
function secureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  chmodSync(home, 0o700);
  const token = path.join(home, "token");
  if (existsSync(token)) chmodSync(token, 0o600);
}

async function waitForHealth(home: string, host: string | undefined, port: number | undefined, timeoutMs = 15_000): Promise<void> {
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

async function waitForExit(pid: number, timeoutMs = 10_000): Promise<boolean> {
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

async function cmdInit(home: string, flags: Record<string, string | boolean>): Promise<void> {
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

async function cmdStart(home: string, flags: Record<string, string | boolean>): Promise<void> {
  secureHome(home);
  const port = numFlag(flags, "port");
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
    const exited = new Promise<never>((_, reject) => {
      onExit = (code) => {
        const stderr = existsSync(stderrFile) ? readFileSync(stderrFile, "utf8").trim() : "";
        reject(new Error(`Daemon exited during start (code ${code ?? "?"})${stderr ? `:\n${stderr.split(/\r?\n/).slice(-15).join("\n")}` : ""}\nSee ${path.join(home, "logs", "daemon.log")}`));
      };
      child.once("exit", onExit);
    });
    try {
      await Promise.race([waitForHealth(home, host, port), exited]);
    } finally {
      if (onExit) child.off("exit", onExit);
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

async function cmdStop(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const port = numFlag(flags, "port");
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
      await waitForExit(owner.pid, 3_000);
    } else if (!exited) {
      const why = shutdownError instanceof Error ? ` (shutdown request failed: ${shutdownError.message})` : "";
      throw new Error(`Daemon (pid ${owner.pid}) did not exit in time${why}; retry with --force`);
    }
  } else if (!requestedShutdown) {
    console.log("pimon is not running.");
    return;
  }

  if (boolFlag(flags, "json")) console.log(JSON.stringify({ stopped: true, pid }));
  else console.log(`pimon stopped${pid ? ` (pid ${pid})` : ""}.`);
}

async function cmdStatus(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const port = numFlag(flags, "port");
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

async function cmdLogs(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const lines = numFlag(flags, "lines") ?? 50;
  const follow = boolFlag(flags, "follow");
  const logFile = path.join(home, "logs", "daemon.log");
  if (existsSync(logFile)) {
    const all = readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
    for (const line of all.slice(-lines)) console.log(line);
  } else if (!follow) {
    console.log(`No log file yet at ${logFile}`);
    return;
  }
  if (!follow) return;
  const client = connectLocal({ home, host: strFlag(flags, "host"), port: numFlag(flags, "port") });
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

async function cmdPlugin(home: string, args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = args[0] ?? "list";
  const client = connectLocal({ home, host: strFlag(flags, "host"), port: numFlag(flags, "port") });
  const asJson = boolFlag(flags, "json");

  if (sub === "list" || sub === "ls") {
    const list = await client.plugins.list();
    if (asJson) return console.log(JSON.stringify(list, null, 2));
    if (list.length === 0) return console.log("No plugins configured. Add one with `pimon plugin add <path-or-package>` or `pimon plugin install <source>`.");
    printTable(
      ["NAME", "STATE", "VERSION", "RELOADS", "SPEC"],
      list.map((p) => [
        p.name,
        p.loaded ? "loaded" : p.enabled ? (p.error ? `error: ${p.error}` : "pending") : "disabled",
        p.version ?? "-",
        String(p.reloads),
        p.spec,
      ]),
    );
    return;
  }

  const optionsRaw = strFlag(flags, "options");
  const options = optionsRaw ? (JSON.parse(optionsRaw) as Record<string, unknown>) : undefined;

  if (sub === "add") {
    const mod = args[1];
    if (!mod) throw new Error("Usage: pimon plugin add <path-or-package> [--options <json>] [--disabled]");
    const enabled = !boolFlag(flags, "disabled");
    const added = await client.plugins.add({ module: localSpec(mod), options, enabled });
    if (asJson) return console.log(JSON.stringify(added, null, 2));
    console.log(`Added plugin "${added.name}" (${added.loaded ? "loaded" : "disabled"})`);
    return;
  }

  if (sub === "install") {
    const source = args[1];
    if (!source) throw new Error("Usage: pimon plugin install <source> [--name <name>] [--ref <ref>] [--no-install] [--force] [--git] [--options <json>]");
    const name = valueFlag(flags, "name");
    const ref = valueFlag(flags, "ref");
    const parsed = parsePluginSource(source, { cwd: process.cwd(), git: boolFlag(flags, "git") });
    await client.health(); // fail before cloning when the daemon is down
    if (parsed.kind === "local") {
      if (ref) throw new Error("--ref needs a git source");
      if (name) throw new Error("--name needs a git source (a local directory is used in place)");
    }
    let dir: string;
    let added;
    if (parsed.kind === "local") {
      dir = parsed.dir;
      added = await client.plugins.add({ module: dir, options, enabled: true });
    } else {
      dir = pluginSrcDir(home, name ? validatePluginDirName(name) : deriveDirName(parsed.url));
      if (existsSync(dir) && !boolFlag(flags, "force")) throw new Error(`${dir} already exists (use --force to replace it)`);
      // Everything that can fail (clone, checkout, entry check, npm) happens in staging; the old
      // checkout and its registration stay untouched until then.
      const old = existsSync(dir) ? (await client.plugins.list()).find((p) => isInPluginsSrc(home, p.spec) && path.relative(p.spec, dir) === "") : undefined;
      const staging = stagePluginFromGit({ home, url: parsed.url, name: path.basename(dir), ref, install: !boolFlag(flags, "no-install") });
      const reAddOld = async () => {
        if (old) await client.plugins.add({ module: dir, options: old.options, enabled: old.enabled }).catch(() => {});
      };
      let backup: string | undefined;
      try {
        if (old) await client.plugins.remove(old.name);
        backup = swapPluginSrc(staging, dir);
      } catch (error) {
        removePluginSrc(staging);
        await reAddOld();
        throw error;
      }
      try {
        added = await client.plugins.add({ module: dir, options, enabled: true });
      } catch (error) {
        restorePluginSrc(dir, backup);
        await reAddOld();
        throw error;
      }
      if (backup) removePluginSrc(backup);
    }
    if (asJson) return console.log(JSON.stringify({ ...added, dir }, null, 2));
    console.log(`Installed plugin "${added.name}" from ${source} (${dir})`);
    return;
  }

  if (sub === "update") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon plugin update <name> [--no-install]");
    // Query first: fails fast when the daemon is down, before git touches the checkout.
    const entry = (await client.plugins.list()).find(
      (p) => p.name === name || (isInPluginsSrc(home, p.spec) && path.basename(path.resolve(p.spec)) === name),
    );
    if (entry && !isInPluginsSrc(home, entry.spec)) throw new Error(`Plugin "${name}" (${entry.spec}) is not a git-installed plugin under ${path.join(home, "plugins-src")}`);
    // The declared name may differ from the plugins-src directory name.
    const dirName = entry ? path.basename(path.resolve(entry.spec)) : name;
    const dir = updatePluginFromGit({ home, name: dirName, install: !boolFlag(flags, "no-install") });
    if (!entry || !entry.enabled) {
      if (asJson) return console.log(JSON.stringify({ name: entry?.name ?? name, dir, reloaded: false }, null, 2));
      console.log(`Updated ${dir}; not reloaded (plugin ${entry ? "is disabled" : "is not registered"})`);
      return;
    }
    const res = await client.plugins.reload(entry.name);
    if (asJson) return console.log(JSON.stringify({ ...res, dir }, null, 2));
    console.log(`Updated plugin "${res.name}" (reloads=${res.reloads})`);
    console.log("note: reload re-imports only the entry module; run `pimon restart` if helper modules changed.");
    return;
  }

  if (sub === "remove" || sub === "rm") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon plugin remove <name> [--purge]");
    // The declared plugin name may differ from its plugins-src directory: purge the registered spec when
    // it lives there, never an unrelated plugins-src/<name>. Unregistered names purge plugins-src/<name> (orphans).
    const purge = boolFlag(flags, "purge");
    let purgeDir: string | undefined;
    if (purge) {
      const list = await client.plugins.list();
      const entry = list.find((p) => p.name === name);
      if (entry === undefined) {
        purgeDir = pluginSrcDir(home, name);
        // Not an orphan if another plugin still loads from it (declared name differs from the directory).
        const owner = list.find((p) => isInPluginsSrc(home, p.spec) && path.relative(p.spec, purgeDir!) === "");
        if (owner) throw new Error(`Checkout "${name}" is still registered as plugin "${owner.name}"; run "pimon plugin remove ${owner.name} --purge"`);
      } else purgeDir = isInPluginsSrc(home, entry.spec) ? path.resolve(entry.spec) : undefined;
    }
    const res = await client.plugins.remove(name);
    const purged = purgeDir !== undefined && existsSync(purgeDir);
    if (purged) removePluginSrc(purgeDir!);
    if (asJson) return console.log(JSON.stringify(purge ? { ...res, purged } : res, null, 2));
    console.log(res.removed ? `Removed plugin "${name}"` : `Plugin "${name}" was not configured`);
    if (purged) console.log(`Deleted ${purgeDir}`);
    return;
  }

  if (sub === "enable") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon plugin enable <name>");
    const res = await client.plugins.enable(name);
    if (asJson) return console.log(JSON.stringify(res, null, 2));
    console.log(`Enabled plugin "${res.name}" (loaded=${res.loaded})`);
    return;
  }

  if (sub === "disable") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon plugin disable <name>");
    const res = await client.plugins.disable(name);
    if (asJson) return console.log(JSON.stringify(res, null, 2));
    console.log(`Disabled plugin "${res.name}"`);
    return;
  }

  if (sub === "reload") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon plugin reload <name> [--watch]");
    const res = await client.plugins.reload(name);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Reloaded plugin "${res.name}" (reloads=${res.reloads})`);

    if (boolFlag(flags, "watch")) {
      const resolved = resolvePluginFile(res.spec, home);
      if (resolved.kind !== "file") throw new Error(`Cannot watch non-file plugin "${res.spec}"`);
      const watchDir = path.dirname(resolved.target);
      console.log(`Watching ${watchDir} for changes (Ctrl+C to stop)...`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watcher = watch(watchDir, { recursive: true }, (_event, filename) => {
        if (filename && !/\.(?:m|c)?[jt]s$/.test(filename)) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          void client.plugins
            .reload(name)
            .then((next) => console.log(`[${new Date().toISOString()}] Reloaded "${next.name}" (reloads=${next.reloads})`))
            .catch((err) => console.error(`[${new Date().toISOString()}] Reload failed: ${err instanceof Error ? err.message : String(err)}`));
        }, 200);
      });
      await new Promise<void>((resolve) => {
        process.once("SIGINT", () => {
          watcher.close();
          resolve();
        });
      });
    }
    return;
  }

  throw new Error(`Unknown plugin subcommand: ${sub}`);
}

/** A string flag that must carry a value (`--name` alone is an error, not silently ignored). */
function valueFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  if (flags[key] === undefined) return undefined;
  const val = strFlag(flags, key);
  if (!val || val.startsWith("-")) throw new Error(`--${key} needs a value`);
  return val;
}

/**
 * `plugin add` paths resolve against the user's cwd, not the daemon's $PIMON_HOME. `./x` and absolute
 * paths always do; other specs only when that path exists (so package specs like `pkg/subpath` keep working).
 */
function localSpec(spec: string): string {
  if (spec.startsWith("file:")) return spec;
  const full = path.resolve(process.cwd(), spec);
  if (spec.startsWith(".") || path.isAbsolute(spec) || path.win32.isAbsolute(spec)) return full;
  return existsSync(full) ? full : spec;
}

async function cmdPeer(home: string, args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = args[0] ?? "list";
  const client = connectLocal({ home, host: strFlag(flags, "host"), port: numFlag(flags, "port") });
  const asJson = boolFlag(flags, "json");

  if (sub === "list" || sub === "ls") {
    let peers = await client.peers.list();
    if (boolFlag(flags, "ping")) {
      peers = await Promise.all(peers.map((p) => (p.enabled ? client.peers.ping(p.name) : Promise.resolve(p))));
    }
    if (asJson) return console.log(JSON.stringify(peers, null, 2));
    if (peers.length === 0) return console.log("No peers configured. Add one with: pimon peer add <name> <url> --token <token>");
    printTable(
      ["NAME", "STATUS", "LATENCY", "NODE", "URL", "BRIDGE"],
      peers.map((p) => [
        p.name,
        p.status,
        p.latencyMs !== undefined ? `${p.latencyMs}ms` : "-",
        p.nodeName ?? "-",
        p.url,
        p.bridgeEvents?.join(",") ?? "-",
      ]),
    );
    return;
  }

  if (sub === "add") {
    const [, name, url] = args;
    const token = strFlag(flags, "token");
    const tokenEnv = strFlag(flags, "token-env");
    if (!name || !url || (!token && !tokenEnv)) {
      throw new Error("Usage: pimon peer add <name> <url> --token <token> | --token-env <ENV> [--bridge <topics>]");
    }
    const bridgeRaw = strFlag(flags, "bridge");
    const bridgeEvents = bridgeRaw
      ? bridgeRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const added = await client.peers.add({ name, url, token, tokenEnv, bridgeEvents });
    const pinged = await client.peers.ping(added.name);
    if (asJson) return console.log(JSON.stringify(pinged, null, 2));
    console.log(`Added peer "${pinged.name}" (${pinged.status}${pinged.latencyMs !== undefined ? `, ${pinged.latencyMs}ms` : ""})`);
    if (pinged.error) console.log(`  warning: ${pinged.error}`);
    return;
  }

  if (sub === "remove" || sub === "rm") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon peer remove <name>");
    const res = await client.peers.remove(name);
    if (asJson) return console.log(JSON.stringify(res, null, 2));
    console.log(res.removed ? `Removed peer "${name}"` : `Peer "${name}" not found`);
    return;
  }

  if (sub === "ping") {
    const name = args[1];
    if (!name) throw new Error("Usage: pimon peer ping <name>");
    const info = await client.peers.ping(name);
    if (asJson) return console.log(JSON.stringify(info, null, 2));
    console.log(`${info.name}: ${info.status} (${info.latencyMs ?? 0}ms)${info.nodeName ? ` node=${info.nodeName}` : ""}${info.error ? ` — ${info.error}` : ""}`);
    if (info.status !== "online") process.exitCode = 1;
    return;
  }

  if (sub === "agents") {
    const peer = args[1];
    if (peer) {
      const agents = await client.peers.agents(peer).list({ includeArchived: boolFlag(flags, "all") });
      if (asJson) return console.log(JSON.stringify(agents, null, 2));
      printTable(
        ["ID", "STATUS", "MODEL", "TITLE"],
        agents.map((a) => [a.id, a.status, a.model ?? "-", a.title ?? "-"]),
      );
      return;
    }
    const fed = await client.peers.federationAgents();
    if (asJson) return console.log(JSON.stringify(fed, null, 2));
    printTable(
      ["PEER", "ID", "STATUS", "MODEL", "TITLE"],
      fed.agents.map((f) => [f.peer, f.agent.id, f.agent.status, f.agent.model ?? "-", f.agent.title ?? "-"]),
    );
    for (const [k, v] of Object.entries(fed.errors)) console.error(`  peer ${k} error: ${v}`);
    return;
  }

  if (sub === "models") {
    const peer = args[1];
    if (peer) {
      const models = await client.peers.models(peer, strFlag(flags, "provider"));
      if (asJson) return console.log(JSON.stringify(models, null, 2));
      printTable(["REF", "NAME", "REASONING"], models.map((m) => [m.ref, m.name, m.reasoning ? "yes" : "no"]));
      return;
    }
    const fed = await client.peers.federationModels();
    if (asJson) return console.log(JSON.stringify(fed, null, 2));
    printTable(["PEER", "REF", "NAME"], fed.models.map((f) => [f.peer, f.model.ref, f.model.name]));
    return;
  }

  if (sub === "rpc") {
    const [, peer, method, payloadRaw] = args;
    if (!peer || !method) throw new Error("Usage: pimon peer rpc <peer> <method> [json]");
    const payload = payloadRaw ? JSON.parse(payloadRaw) : {};
    const result = await client.peers.rpc(peer, method, payload);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown peer subcommand: ${sub}`);
}

async function cmdAgent(home: string, args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = args[0] ?? "list";
  const client = connectLocal({ home, host: strFlag(flags, "host"), port: numFlag(flags, "port") });
  const peer = strFlag(flags, "peer");
  const api = peer ? client.peers.agents(peer) : client.agents;
  const asJson = boolFlag(flags, "json");

  if (sub === "list" || sub === "ls") {
    const list = await api.list({ includeArchived: boolFlag(flags, "all") });
    if (asJson) return console.log(JSON.stringify(list, null, 2));
    if (list.length === 0) return console.log("No agents.");
    printTable(
      ["ID", "STATUS", "MODEL", "MODE", "TITLE"],
      list.map((a) => [a.id, a.status, a.model ?? "-", a.currentModeId ?? "-", a.title ?? "-"]),
    );
    return;
  }

  if (sub === "create") {
    const model = strFlag(flags, "model");
    const cwdFlag = strFlag(flags, "cwd");
    // The daemon needs an absolute path; a peer's paths are its own, so they go as given.
    const cwd = peer ? (cwdFlag ?? process.cwd()) : path.resolve(cwdFlag ?? ".");
    if (!model) throw new Error("Usage: pimon agent create --model <provider/model> [--cwd <dir>] [--prompt <text>]");
    const created = await api.create({
      model,
      cwd,
      title: strFlag(flags, "title"),
      prompt: strFlag(flags, "prompt"),
      modeId: strFlag(flags, "mode"),
    });
    if (asJson) console.log(JSON.stringify(created, null, 2));
    else console.log(`Created agent ${created.id}${peer ? ` on peer "${peer}"` : ""}`);
    return;
  }

  if (sub === "show") {
    const id = args[1];
    if (!id) throw new Error("Usage: pimon agent show <id> [--peer <name>]");
    const agent = await api.get(id);
    if (!agent) throw new Error(`No such agent ${id}`);
    if (asJson) return console.log(JSON.stringify(agent, null, 2));
    console.log(`${agent.id}  ${agent.status}${agent.archivedAt ? " (archived)" : ""}`);
    console.log(`  model:   ${agent.model ?? "-"}   mode: ${agent.currentModeId ?? "-"}`);
    console.log(`  title:   ${agent.title ?? "-"}`);
    console.log(`  cwd:     ${agent.cwd}`);
    if (agent.parentId) console.log(`  parent:  ${agent.parentId}`);
    if (agent.activeTurn) console.log(`  turn:    ${agent.activeTurn.turnId} (since ${agent.activeTurn.startedAt})`);
    if (agent.pendingPermissions.length > 0) {
      console.log("  pending permission requests:");
      for (const request of agent.pendingPermissions) {
        console.log(`    ${request.id}  ${request.title || request.name}`);
        console.log(`      pimon agent approve ${agent.id} ${request.id}   |   pimon agent deny ${agent.id} ${request.id}`);
      }
    }
    const timeline = agent.timeline ?? [];
    if (timeline.length > 0) {
      console.log("  latest turn:");
      for (const entry of timeline.slice(-20)) console.log(`    ${timelineLine(entry.item)}`);
    }
    return;
  }

  if (sub === "watch") {
    const id = args[1];
    if (!id) throw new Error("Usage: pimon agent watch <id> [--peer <name>]");
    const agent = await api.get(id);
    if (!agent) throw new Error(`No such agent ${id}`);
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    process.once("SIGTERM", () => ac.abort());
    if (!asJson) console.error(`Watching ${id} (Ctrl+C to stop)...`);
    // Requests already waiting would otherwise never show up in the stream.
    for (const request of agent.pendingPermissions) {
      const event: AgentEvent = { type: "permission.requested", agentId: id, request };
      if (asJson) console.log(JSON.stringify(event));
      else printAgentEvent(event);
    }
    try {
      for await (const event of api.stream({ agentId: id, signal: ac.signal })) {
        if (asJson) console.log(JSON.stringify(event));
        else printAgentEvent(event);
      }
    } catch (error) {
      if (!ac.signal.aborted) throw error;
    }
    return;
  }

  if (sub === "approve" || sub === "deny") {
    const [, id, requestId] = args;
    if (!id || !requestId) throw new Error(`Usage: pimon agent ${sub} <id> <requestId> [--message <text>]`);
    const message = strFlag(flags, "message");
    await api.answerPermission(id, requestId, { behavior: sub === "approve" ? "allow" : "deny", ...(message ? { message } : {}) });
    if (asJson) console.log(JSON.stringify({ ok: true, id, requestId, behavior: sub === "approve" ? "allow" : "deny" }));
    else console.log(`${sub === "approve" ? "Approved" : "Denied"} ${requestId} on ${id}`);
    return;
  }

  if (sub === "send") {
    const id = args[1];
    const text = args.slice(2).join(" ");
    if (!id || !text) throw new Error("Usage: pimon agent send <id> <text> [--peer <name>]");
    await api.send(id, text);
    console.log(`Sent message to ${id}${peer ? ` on peer "${peer}"` : ""}`);
    return;
  }

  if (sub === "abort") {
    const id = args[1];
    if (!id) throw new Error("Usage: pimon agent abort <id>");
    await api.abort(id);
    console.log(`Aborted ${id}`);
    return;
  }

  if (sub === "archive") {
    const id = args[1];
    if (!id) throw new Error("Usage: pimon agent archive <id>");
    const res = await api.archive(id);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Archived ${id} at ${res.archivedAt}`);
    return;
  }

  throw new Error(`Unknown agent subcommand: ${sub}`);
}

/** One line for a timeline item (`user_message`, `assistant_message`, `tool_call`, ...). */
function timelineLine(item: Record<string, unknown>): string {
  const text = typeof item.text === "string" ? item.text.replace(/\s+/g, " ").slice(0, 160) : "";
  if (item.type === "user_message") return `[user] ${text}`;
  if (item.type === "assistant_message") return `[assistant] ${text}`;
  if (item.type === "tool_call") return `[tool] ${String(item.name ?? "?")} ${JSON.stringify(item.detail ?? {}).slice(0, 120)}`;
  return `[${String(item.type ?? "item")}] ${text || JSON.stringify(item).slice(0, 160)}`;
}

function permissionLine(agentId: string, request: PermissionRequest): string {
  return `[permission] ${request.id} ${request.title || request.name}  (pimon agent approve|deny ${agentId} ${request.id})`;
}

let midLine = false;
/** Streams text deltas inline; every other event on its own line. Coarse `timeline` events repeat the granular ones and are skipped. */
function printAgentEvent(event: AgentEvent): void {
  const line = (text: string) => {
    if (midLine) process.stdout.write("\n");
    midLine = false;
    console.log(text);
  };
  switch (event.type) {
    case "delta":
      process.stdout.write(event.text);
      midLine = !event.text.endsWith("\n");
      return;
    case "message.end":
      if (event.role === "user") line(`[user] ${event.text}`);
      else if (midLine) line("");
      return;
    case "tool.start":
      return line(`[tool] ${event.toolName} ${JSON.stringify(event.args).slice(0, 160)}`);
    case "tool.end":
      return line(`[tool] ${event.toolName} ${event.isError ? "failed" : "done"}${event.durationMs !== undefined ? ` (${event.durationMs}ms)` : ""}`);
    case "turn.started":
      return line(`[turn] ${event.turnId} started`);
    case "turn.ended":
      return line(`[turn] ${event.turnId ?? "?"} ${event.outcome.kind}${event.outcome.kind === "failed" ? `: ${event.outcome.error.message}` : ""}`);
    case "permission.requested":
      return line(permissionLine(event.agentId, event.request));
    case "permission.resolved":
      return line(`[permission] ${event.requestId} ${String(event.response.behavior)}`);
    case "status":
      return line(`[status] ${event.status}`);
    case "timeline":
    case "thinking":
      return;
    default:
      return line(`[${event.type}]`);
  }
}

async function cmdModels(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const client = connectLocal({ home, host: strFlag(flags, "host"), port: numFlag(flags, "port") });
  const models = await client.models(strFlag(flags, "provider"));
  if (boolFlag(flags, "json")) return console.log(JSON.stringify(models, null, 2));
  if (models.length === 0) return console.log("No models registered.");
  printTable(
    ["REF", "NAME", "REASONING", "CONTEXT"],
    models.map((m) => [m.ref, m.name, m.reasoning ? "yes" : "no", m.contextWindow !== undefined ? String(m.contextWindow) : "-"]),
  );
}

async function cmdService(home: string, args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = args[0] ?? "status";
  const cfg = {
    repoRoot: REPO_ROOT,
    home,
    nodePath: process.execPath,
    port: numFlag(flags, "port"),
    host: strFlag(flags, "host"),
    allowRemote: boolFlag(flags, "allow-remote"),
  };
  if (sub === "print") {
    const rendered = renderService(cfg);
    if (boolFlag(flags, "json")) console.log(JSON.stringify(rendered, null, 2));
    else {
      console.log(`# Target: ${rendered.path} (${rendered.kind})`);
      console.log(rendered.content);
    }
    return;
  }
  if (sub === "install") {
    const res = installService(cfg);
    if (boolFlag(flags, "json")) console.log(JSON.stringify(res, null, 2));
    else console.log(res.detail);
    return;
  }
  if (sub === "uninstall") {
    const res = uninstallService(cfg);
    if (boolFlag(flags, "json")) console.log(JSON.stringify(res, null, 2));
    else console.log(res.detail);
    return;
  }
  if (sub === "status") {
    const res = serviceStatus(cfg);
    if (boolFlag(flags, "json")) console.log(JSON.stringify(res, null, 2));
    else console.log(`service: installed=${res.installed} active=${res.active}\n  path: ${res.path}\n  ${res.detail}`);
    return;
  }
  throw new Error(`Unknown service subcommand: ${sub}`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = positionals;
  if (!cmd || cmd === "help" || boolFlag(flags, "help")) {
    printHelp();
    return;
  }
  const home = defaultPimonHome(strFlag(flags, "home"));

  switch (cmd) {
    case "init":
      return cmdInit(home, flags);
    case "start":
      return cmdStart(home, flags);
    case "stop":
      return cmdStop(home, flags);
    case "restart":
      await cmdStop(home, flags);
      return cmdStart(home, flags);
    case "status":
      return cmdStatus(home, flags);
    case "logs":
      return cmdLogs(home, flags);
    case "models":
      return cmdModels(home, flags);
    case "token": {
      const conn = readLocalConnection({ home, host: strFlag(flags, "host"), port: numFlag(flags, "port") });
      if (boolFlag(flags, "json")) console.log(JSON.stringify({ url: conn.baseUrl, token: conn.token }, null, 2));
      else {
        console.log(`URL:   ${conn.baseUrl}`);
        console.log(`Token: ${conn.token}`);
      }
      return;
    }
    case "plugin":
    case "plugins":
      return cmdPlugin(home, rest, flags);
    case "peer":
    case "peers":
      return cmdPeer(home, rest, flags);
    case "agent":
    case "agents":
      return cmdAgent(home, rest, flags);
    case "service":
      return cmdService(home, rest, flags);
    default:
      throw new Error(`Unknown command: ${cmd}. Run \`pimon help\`.`);
  }
}

main().catch((error) => {
  if (error instanceof PimonClientError) {
    console.error(`Error (HTTP ${error.status}): ${error.message}`);
  } else {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(1);
});
