// Declarative MCP servers for one agent (`CreateAgentInput.mcpServers`): validation of untrusted
// input, and the Pi extension that connects them. Pure mechanism: which servers an agent gets is the
// caller's business.
import path from "node:path";
import { createMcpExtension, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { McpServerSpec } from "../sdk/plugin.ts";

export type McpServers = Record<string, McpServerSpec>;

const SERVER_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SERVERS = 32;
const MAX_ENTRIES = 64;
const MAX_TEXT = 8192;

class Invalid extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A literal string. Pi resolves header and env values as templates (`$NAME`, `${NAME}`, `$$`, `$!`)
 * or, when they start with `!`, as shell commands (core/resolve-config-value.js): refuse both
 * everywhere, so nothing a caller sends is ever expanded or run. Messages name the field, never the
 * value (it may be a token).
 */
function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Invalid(`${where} must be a non-empty string`);
  if (value.length > MAX_TEXT) throw new Invalid(`${where} is longer than ${MAX_TEXT} characters`);
  if (value.includes("$")) throw new Invalid(`${where} must not contain "$" (it would be expanded)`);
  if (value.trimStart().startsWith("!")) throw new Invalid(`${where} must not start with "!" (it would run as a command)`);
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) throw new Invalid(`${where} must not contain control characters`);
  return value;
}

function keyName(key: string, pattern: RegExp, where: string): string {
  // The patterns leave out `$` and `!` already.
  if (RESERVED.has(key) || !pattern.test(key)) throw new Invalid(`${where} has an invalid name`);
  return key;
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Invalid(`${where}: unknown field "${RESERVED.has(key) ? "(reserved)" : key.slice(0, 64)}"`);
  }
}

function stringMap(value: unknown, pattern: RegExp, where: string, caseInsensitiveKeys = false): Record<string, string> {
  if (!isPlainObject(value)) throw new Invalid(`${where} must be an object of strings`);
  const keys = Object.keys(value);
  if (keys.length > MAX_ENTRIES) throw new Invalid(`${where} has more than ${MAX_ENTRIES} entries`);
  const seen = new Set<string>();
  return Object.fromEntries(
    keys.map((key) => {
      const checked = keyName(key, pattern, `${where} key`);
      if (caseInsensitiveKeys) {
        const lower = checked.toLowerCase();
        if (seen.has(lower)) throw new Invalid(`${where} has duplicate header "${lower}"`);
        seen.add(lower);
      }
      return [checked, text(value[key], `${where}.${key}`)];
    }),
  );
}

function server(raw: unknown, where: string): McpServerSpec {
  if (!isPlainObject(raw)) throw new Invalid(`${where} must be an object`);
  if (raw.type === "stdio") {
    onlyKeys(raw, ["type", "command", "args", "env"], where);
    const command = text(raw.command, `${where}.command`);
    if (!command.trim()) throw new Invalid(`${where}.command must be a non-empty string`);
    const spec: McpServerSpec = { type: "stdio", command };
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.length > MAX_ENTRIES) throw new Invalid(`${where}.args must be a list of at most ${MAX_ENTRIES} strings`);
      if (raw.args.length) spec.args = raw.args.map((arg, i) => text(arg, `${where}.args[${i}]`));
    }
    if (raw.env !== undefined) {
      const env = stringMap(raw.env, ENV_NAME, `${where}.env`);
      // Empty lists and maps are left out: `{}` and absent compare equal (no reopen on PATCH).
      if (Object.keys(env).length) spec.env = env;
    }
    return spec;
  }
  if (raw.type === "sse") throw new Invalid(`${where}: legacy SSE transport is not supported; use the Streamable HTTP URL`);
  if (raw.type !== undefined && raw.type !== "http") throw new Invalid(`${where}.type must be "http" or "stdio"`);
  onlyKeys(raw, ["type", "url", "headers"], where);
  const url = text(raw.url, `${where}.url`);
  if (!URL.canParse(url)) throw new Invalid(`${where}.url must be an http(s) URL`);
  const parsedUrl = new URL(url);
  if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Invalid(`${where}.url must be an http(s) URL`);
  if (parsedUrl.username || parsedUrl.password) throw new Invalid(`${where}.url must not contain embedded credentials (use headers)`);
  const spec: McpServerSpec = { type: "http", url };
  if (raw.headers !== undefined) {
    const headers = stringMap(raw.headers, HEADER_NAME, `${where}.headers`, true);
    if (Object.keys(headers).length) spec.headers = headers;
  }
  return spec;
}

/** A sanitized copy of untrusted `mcpServers` (only known fields, fresh objects), or the reason it is refused. */
export function checkMcpServers(value: unknown): McpServers | string {
  try {
    if (!isPlainObject(value)) throw new Invalid("mcpServers must be an object of servers by name");
    const names = Object.keys(value);
    if (names.length > MAX_SERVERS) throw new Invalid(`mcpServers has more than ${MAX_SERVERS} servers`);
    const namespaces = new Set<string>();
    const out: McpServers = {};
    for (const name of names) {
      if (RESERVED.has(name) || !SERVER_NAME.test(name)) throw new Invalid("mcpServers: invalid server name (use 1-64 letters, digits, _ and -)");
      // Pi names tools `mcp__<server with - as _>__<tool>`: two such servers would share them.
      const namespace = name.replace(/-/g, "_");
      if (namespaces.has(namespace)) throw new Invalid(`mcpServers.${name} clashes with a server differing only in "-" and "_"`);
      namespaces.add(namespace);
      out[name] = server(value[name], `mcpServers.${name}`);
    }
    return out;
  } catch (error) {
    if (error instanceof Invalid) return error.message;
    throw error;
  }
}

/** An OAuth credential store that holds nothing (`McpOAuthCredentialStore`'s surface). */
const NO_CREDENTIALS = {
  forServer: () => ({ load: () => undefined, save: () => {}, withRefreshLock: <T>(fn: () => Promise<T>) => fn() }),
  tokens: () => undefined,
  remove: () => false,
};

/**
 * Pi's MCP extension for these servers only: no `mcp.json` (agent dir or project), every tool
 * `direct` (declared to the model and called through Pi's tool pipeline, so `tool_call` and the
 * permission gate see it; never codemode), nothing written back.
 */
export function mcpExtension(servers: McpServers, dataDir: string, onNote?: (line: string) => void): ExtensionFactory {
  const entries = Object.entries(servers).map(([name, spec]) => ({
    name,
    config: { ...spec, exposure: "direct" as const },
    source: "pimon:agent",
    scope: "global" as const,
  }));
  const factory = createMcpExtension({
    loadConfig: () => ({ servers: entries as never, errors: [], autoEnableCodemode: false }),
    // Pi's default store is `mcp-auth.json` in its global agent dir (the user's own Pi sign-ins), used for
    // every server without an Authorization header: keep and read no OAuth state at all.
    credentials: NO_CREDENTIALS as never,
    logPath: path.join(dataDir, "agent", "mcp.log"),
    openUrl: () => {},
    updateConfig: () => {
      throw new Error("This agent's MCP servers are set by its creator (PATCH /agents/:id).");
    },
  });
  return (pi) =>
    factory(
      Object.create(pi, {
        // No `/mcp` command: a user message starting with `/mcp` goes to the model, as for agents without servers.
        registerCommand: { value: () => {} },
        // Sessions run without a UI, so Pi's notices about servers would vanish: pass them on, redacted.
        on: { value: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => pi.on(event as never, ((e: unknown, ctx: unknown) => handler(e, noting(ctx, onNote))) as never) },
      }),
    );
}

/** `ctx` whose `ui.notify` also reports to `onNote`. */
function noting(ctx: unknown, onNote: ((line: string) => void) | undefined): unknown {
  if (!onNote || !ctx || typeof ctx !== "object") return ctx;
  return Object.create(ctx, {
    ui: {
      get: () => {
        const ui = (ctx as { ui?: { notify?: (message: string, type?: string) => void } }).ui;
        if (!ui || typeof ui !== "object") return ui;
        return Object.create(ui, {
          notify: {
            value: (message: string, type?: string) => {
              for (const line of redactNotice(message)) onNote(line);
              ui.notify?.(message, type);
            },
          },
        });
      },
    },
  });
}

/**
 * Server names and states from a Pi MCP notice, nothing else: error texts may carry URLs, headers or
 * tokens, so they never reach the log.
 */
export function redactNotice(message: string): string[] {
  const lines = [...message.matchAll(/^\s+([a-zA-Z0-9_-]{1,64}): (needs sign-in|failed)\b/gm)].map((m) => `mcp server ${m[1]}: ${m[2]}`);
  if (lines.length) return lines;
  if (message.startsWith("MCP failed to load")) return ["mcp: failed to load"];
  if (message.startsWith("MCP servers are still connecting")) return ["mcp: servers still connecting"];
  return [];
}
