// CLI argument parsing, flag helpers, table formatting, backward log tailing, and help text.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { parsePort } from "../sdk/client-node.ts";

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

// Flags that never take a value, so `--purge foo` keeps `foo` as a positional.
const BOOLEAN_FLAGS = new Set(["daemon", "follow", "force", "json", "disabled", "watch", "ping", "all", "no-install", "purge", "git", "help", "allow-remote"]);
// Flags that always require a value (so values starting with `-`, e.g. `--prompt "- list tasks"`, work).
const VALUE_FLAGS = new Set([
  "home", "host", "port", "plugins", "lines", "model", "cwd", "title", "mode", "thinking", "prompt",
  "behavior", "message", "peer", "provider", "options", "name", "ref", "token", "token-env", "bridge",
]);
const SHORT_FLAGS: Record<string, string> = { d: "daemon", f: "follow", n: "lines", p: "port", h: "help" };

export function parseArgs(argv: string[]): ParsedArgs {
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
        if (next !== undefined && !BOOLEAN_FLAGS.has(key) && (VALUE_FLAGS.has(key) || !next.startsWith("-"))) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith("-") && arg.length >= 2) {
      // Support bundled short flags (e.g. `-fn 50`, `-dh`) and attached values (`-n50`).
      const chars = arg.slice(1);
      let handled = true;
      for (let j = 0; j < chars.length; j += 1) {
        const ch = chars[j]!;
        const key = SHORT_FLAGS[ch];
        if (!key) {
          if (chars.length === 1) {
            flags[ch] = true;
          } else {
            handled = false;
          }
          break;
        }
        if (VALUE_FLAGS.has(key)) {
          const rest = chars.slice(j + 1);
          if (rest) {
            flags[key] = rest;
          } else if (argv[i + 1] !== undefined) {
            flags[key] = argv[++i]!;
          } else {
            flags[key] = true;
          }
          break;
        }
        flags[key] = true;
      }
      if (!handled) positionals.push(arg);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

/** `Header=answer` arguments as `{ Header: answer }`; split at the first `=`, so answers may hold `=`. */
export function parseAnswers(pairs: string[]): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`Expected Header=answer, got "${pair}"`);
    const header = pair.slice(0, eq);
    if (Object.hasOwn(answers, header)) throw new Error(`Header "${header}" is answered twice`);
    // defineProperty: a `__proto__` header stays an own key instead of setting the prototype.
    Object.defineProperty(answers, header, { value: pair.slice(eq + 1), enumerable: true, writable: true, configurable: true });
  }
  return answers;
}

export function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

export function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = strFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for --${key}: ${raw}`);
  return n;
}

export function portFlag(flags: Record<string, string | boolean>, key = "port"): number | undefined {
  const raw = strFlag(flags, key);
  if (raw === undefined) return undefined;
  return parsePort(raw, `--${key}`);
}

export function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true" || flags[key] === "1";
}

/** A string flag that must carry a value (`--name` alone is an error, not silently ignored). */
export function valueFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  if (flags[key] === undefined) return undefined;
  const val = strFlag(flags, key);
  if (!val || val.startsWith("-")) throw new Error(`--${key} needs a value`);
  return val;
}

/** Reads the last `count` non-empty lines of `file` by scanning backwards in 64KB chunks. */
export function readTailLines(file: string, count: number): string[] {
  if (count <= 0) return [];
  const size = statSync(file).size;
  if (size === 0) return [];
  const CHUNK = 64 * 1024;
  const fd = openSync(file, "r");
  const chunks: Buffer[] = [];
  let pos = size;
  let newlineCount = 0;
  try {
    while (pos > 0 && newlineCount <= count) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      readSync(fd, buf, 0, len, pos);
      chunks.unshift(buf);
      for (let i = 0; i < len; i += 1) {
        if (buf[i] === 0x0a) newlineCount += 1;
      }
    }
  } finally {
    closeSync(fd);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const lines = text.split(/\r?\n/).filter(Boolean);
  return lines.slice(-count);
}

export function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  console.log(fmt(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) console.log(fmt(row));
}

export function printHelp(): void {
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
  pimon agent answer <id> <requestId> "Header=answer" ...   Answer a question request
  pimon agent abort <id> [--peer <name>]
  pimon agent archive <id> [--peer <name>]

OS Service:
  pimon service print|install|uninstall|status [--allow-remote]   (--allow-remote: needed with a non-loopback --host)`);
}
