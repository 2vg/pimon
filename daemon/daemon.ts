// The always-on daemon: the Pi host, the event layer, the plugins listed in settings.json, and a
// local control API. With no plugins configured it runs the core alone.
//
//   [PIMON_HOME=~/.pimon] [PIMON_HOST=127.0.0.1] [PIMON_PORT=18720] [PIMON_BRAINS=module.ts]
//   [PIMON_THINKING=off] [PIMON_PLUGINS='[...]'] [PIMON_ALLOW_REMOTE=1] bun run daemon
//
// The API listens on 127.0.0.1 by default and needs `Authorization: Bearer <token>`; the token is in
// `$PIMON_HOME/token` (created on first start, mode 0600). Any other bind address needs an explicit
// opt-in (`allowRemote: true`, PIMON_ALLOW_REMOTE=1 or `pimon start --allow-remote`). With `webhookPort` (or
// PIMON_WEBHOOK_PORT / PIMON_WEBHOOK_HOST) a second listener serves the webhook routes (`/hook/*`)
// and nothing else, for a tunnel to expose; the admin port then no longer serves them.
//
// Crash-only: one daemon per home (`$PIMON_HOME/daemon.lock`), and a startup error or an uncaught
// exception logs and exits non-zero, for a supervisor to restart it. The lock and the port are taken
// before anything is recovered, so a second daemon fails before it re-delivers or kills anything.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createEventLayer } from "../events/index.ts";
import type { BusEvent } from "../events/bus.ts";
import type { RouteRegistrar, RouteRequest, RouteResponse } from "../events/sources.ts";
import { isTopicPattern, topicMatches } from "../events/topic.ts";
import { ScheduleInputError } from "../events/scheduler.ts";
import { z } from "zod";
import { AgentConflictError, AgentInputError, createAgentApi, deepMerge, PiAgentHost } from "../host/pi-agent-host.ts";
import { type Brain, registerScripted } from "../host/scripted-models.ts";
import { DEFAULT_PORT, defaultPimonHome, isLoopbackHost, parsePort, PimonClientError } from "../sdk/client-node.ts";
import { type McpServerSpec, PLUGIN_API_VERSION, PLUGIN_SDK_VERSION, SYSTEM_PROMPT_BASES } from "../sdk/plugin.ts";
import { acquireLock } from "./lock.ts";
import { PeerManager } from "./peers.ts";
import { createPluginRuntime, PluginManager, toModelInfo } from "./plugin-loader.ts";
import { parseThinkingLevel, readSettings } from "./settings.ts";

const home = defaultPimonHome();
// Owner only: the token, auth.json and every agent's sessions live here.
mkdirSync(home, { recursive: true, mode: 0o700 });
if (process.platform !== "win32") chmodSync(home, 0o700);
const settingsFile = path.join(home, "settings.json");
const settings = readSettings(settingsFile);
// `||`, not `??`: an empty variable means unset (an empty host would bind every interface, port 0 a random one).
const bindHost = process.env.PIMON_HOST || settings.host || "127.0.0.1";
const port = process.env.PIMON_PORT ? parsePort(process.env.PIMON_PORT, "PIMON_PORT") : (settings.port ?? DEFAULT_PORT);
const allowRemote = settings.allowRemote === true || process.env.PIMON_ALLOW_REMOTE === "1";
if (!isLoopbackHost(bindHost) && !allowRemote) {
  throw new Error(
    `Refusing to listen on ${bindHost}: the API token grants full control of every agent (shell and file access). ` +
      `Set "allowRemote": true in ${settingsFile}, PIMON_ALLOW_REMOTE=1 or pass --allow-remote to expose it.`,
  );
}
const thinkingLevel = process.env.PIMON_THINKING ? parseThinkingLevel(process.env.PIMON_THINKING, "PIMON_THINKING") : settings.thinkingLevel;

const nodeIdFile = path.join(home, "node-id");
if (!existsSync(nodeIdFile)) writeFileSync(nodeIdFile, randomUUID(), { mode: 0o600 });
const nodeId = readFileSync(nodeIdFile, "utf8").trim();
const nodeName =
  process.env.PIMON_NODE_NAME ??
  (typeof settings.nodeName === "string" && settings.nodeName.trim() ? settings.nodeName.trim() : os.hostname());

// The log goes to $PIMON_HOME/logs/daemon.log and, best effort, to stdout. Writing the log must
// never throw: a closed stdout (the parent went away) once hung the shutdown on EPIPE.
mkdirSync(path.join(home, "logs"), { recursive: true });
const logPath = path.join(home, "logs", "daemon.log");
/** At start, a log past this size moves to `daemon.log.1` (replacing the previous one). */
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
try {
  if (statSync(logPath).size > LOG_ROTATE_BYTES) renameSync(logPath, `${logPath}.1`);
} catch {
  // No log yet, or it cannot be moved (held open on Windows): keep appending.
}
const logFile = createWriteStream(logPath, { flags: "a" });
logFile.on("error", () => {});
let stdoutOpen = true;
process.stdout.on("error", () => {
  stdoutOpen = false;
});
function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}\n`;
  logFile.write(stamped);
  if (!stdoutOpen) return;
  try {
    process.stdout.write(stamped);
  } catch {
    stdoutOpen = false;
  }
}

let lock: { release(): void } | undefined;
// The lock goes last, as the process ends: until then this daemon still holds the port and may run turns.
process.on("exit", () => lock?.release());
let exiting = false;
/** Logs and exits non-zero; the state on disk is what a restart recovers from. */
function fatal(what: string, error: unknown): void {
  // Non-zero whatever ends the process from here on (also a second fatal, or a shutdown racing it).
  process.exitCode = 1;
  if (exiting) return;
  exiting = true;
  log(`fatal: ${what}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  if (logFile.destroyed || logFile.writableEnded) process.exit(1);
  logFile.end(() => process.exit(1));
  setTimeout(() => process.exit(1), 2000).unref();
}

let uncaught = 0;
// Also a startup error (lock held, port taken, bad settings): a throw at the top level arrives here.
process.on("uncaughtException", (error) => fatal("uncaughtException", error));
// A forgotten promise in a plugin is logged and counted (see /health), not fatal.
process.on("unhandledRejection", (error) => {
  uncaught += 1;
  log(`unhandledRejection: ${error instanceof Error ? error.stack : String(error)}`);
});

lock = acquireLock(path.join(home, "daemon.lock"));

// The port next: requests get 503 until recovery is done.
let ready = false;
const server = createServer((req, res) => {
  if (ready) void handle(req, res);
  else send(res, 503, { error: "starting" });
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, bindHost, () => {
    server.off("error", reject);
    resolve();
  });
});
server.on("error", (error) => log(`server error: ${error}`));
const boundAdmin = server.address() as AddressInfo;
log(`listening on ${boundAdmin.address}:${boundAdmin.port}`);
if (!isLoopbackHost(bindHost)) {
  log(
    `WARNING: the API listens on ${bindHost}, reachable from other machines. Its bearer token grants full ` +
      "control of every agent and plugin (shell commands, file access). Put it behind TLS, a VPN or an SSH tunnel.",
  );
}

const tokenFile = path.join(home, "token");
if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(24).toString("hex"), { mode: 0o600 });
else if (process.platform !== "win32") chmodSync(tokenFile, 0o600);
const token = readFileSync(tokenFile, "utf8").trim();

// ---- models
const modelRuntime = await ModelRuntime.create({
  authPath: path.join(home, "auth.json"),
  modelsPath: null,
  refreshOnCreate: false,
});
const brainsPath = process.env.PIMON_BRAINS;
if (brainsPath) {
  const module = await import(pathToFileURL(path.resolve(brainsPath)).href);
  await registerScripted(modelRuntime, module.brains as Record<string, Brain>);
  log(`scripted models: ${Object.keys(module.brains).join(", ")}`);
}

// ---- host, event layer and plugins
// `$PIMON_HOME/settings.json`:
//   {
//     "pi": { ...Pi settings for every agent, e.g. "compaction": { "enabled": true } },
//     "profiles": [ { "match": { "model": "anthropic/*", "metadata": { "team": { "role": "lead" } } },
//                     "pi": { ...overrides },
//                     "gateReads": true } ],               // every matching profile applies, in order
//     "idleCloseMs": 1800000,                               // 0: never close idle sessions
//     "maxActiveChildren": 8,                               // fail-fast cap on delegated agents
//     "maxRunningTurns": 4,                                 // turns at once; approval waits free their slot
//     "onInterrupted": "fail" | "resume",
//     "maxArchivedAgents": 500,                             // archived agents kept; 0: no cap
//     "archivedRetentionMs": 2592000000,                    // archived agents dropped after (30 days); 0: never
//     "permissionTimeoutMs": 0,                             // deny unanswered permission requests after; 0: never
//     "webhookPort": 18721, "webhookHost": "127.0.0.1",     // a separate listener for /hook/* only; 0 or unset: off
//     "plugins": [ "./my-plugin.ts", { "module": "my-plugin", "options": {}, "enabled": true } ]
//   }
// Plugin paths are relative to $PIMON_HOME; other names load as packages. `PIMON_PLUGINS`
// (a JSON list of the same shape, paths relative to the working directory) replaces the list.
type Profile = NonNullable<typeof settings.profiles>[number];
const profiles: Profile[] = settings.profiles ?? [];

// The webhook listener, like the admin one, is bound before anything is recovered (503 until ready).
/** 1..65535 (a number or digits-only string); unset, null, false, "" and 0 mean off, like every `0 = off` setting. */
function parseWebhookPort(value: unknown): number | null {
  if (value === undefined || value === null || value === false) return null;
  let n = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return null;
    if (!/^\d+$/.test(text)) throw new Error(`Invalid webhookPort ${JSON.stringify(value)}`);
    n = Number(text);
  }
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid webhookPort ${JSON.stringify(value)}`);
  return n === 0 ? null : n;
}
const webhookPort = parseWebhookPort(process.env.PIMON_WEBHOOK_PORT || settings.webhookPort);
let webhookServer: ReturnType<typeof createServer> | undefined;
if (webhookPort !== null) {
  const webhookHost = process.env.PIMON_WEBHOOK_HOST || settings.webhookHost || "127.0.0.1";
  const listener = createServer((req, res) => {
    if (ready) void handle(req, res, true);
    else send(res, 503, { error: "starting" });
  });
  // Unauthenticated and meant to be exposed: slow or endless requests are cut short.
  listener.headersTimeout = 10_000;
  listener.requestTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(webhookPort, webhookHost, () => {
      listener.off("error", reject);
      resolve();
    });
  });
  listener.on("error", (error) => log(`webhook server error: ${error}`));
  webhookServer = listener;
  const bound = listener.address() as AddressInfo;
  log(`webhooks listening on ${bound.address}:${bound.port}`);
}

function globMatch(pattern: string, value: string): boolean {
  const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return regex.test(value);
}
/** Every key of `want` is in `have` with an equal value; nested objects compare the same way. */
function partialMatch(want: unknown, have: unknown): boolean {
  if (want && typeof want === "object" && !Array.isArray(want)) {
    if (!have || typeof have !== "object") return false;
    return Object.entries(want).every(([key, value]) => partialMatch(value, (have as Record<string, unknown>)[key]));
  }
  return want === have;
}

function profilesOf(agent: { model: string | null; metadata: Record<string, unknown> }): Profile[] {
  return profiles.filter((profile) => {
    const { model, metadata } = profile.match ?? {};
    if (model && !globMatch(model, agent.model ?? "")) return false;
    return !metadata || partialMatch(metadata, agent.metadata);
  });
}

const host = new PiAgentHost({
  ...(settings.pi ? { settings: settings.pi } : {}),
  ...(typeof settings.defaultSystemPrompt === "string" ? { defaultSystemPrompt: settings.defaultSystemPrompt } : {}),
  ...(settings.defaultSystemPromptBase ? { defaultSystemPromptBase: settings.defaultSystemPromptBase } : {}),
  settingsFor: (agent) => profilesOf(agent).reduce<Record<string, unknown>>((merged, p) => deepMerge(merged, p.pi ?? {}), {}),
  // The last matching profile that says so decides; none: the host's default (gated for delegated agents).
  gateReadsFor: (agent) => profilesOf(agent).reduce<boolean | undefined>((gate, p) => p.gateReads ?? gate, undefined),
  // The token, auth.json, sessions and logs, and plugins' state; only the directories plugins declare
  // (`protectedExceptions`, inside their own data directory) stay reachable.
  protectedDirs: [home],
  idleCloseMs: settings.idleCloseMs ?? 30 * 60_000,
  ...(settings.maxActiveChildren !== undefined ? { maxActiveChildren: settings.maxActiveChildren } : {}),
  ...(settings.maxRunningTurns !== undefined ? { maxRunningTurns: settings.maxRunningTurns } : {}),
  onInterrupted: settings.onInterrupted ?? "fail",
  ...(settings.maxArchivedAgents !== undefined ? { maxArchivedAgents: settings.maxArchivedAgents } : {}),
  ...(settings.archivedRetentionMs !== undefined ? { archivedRetentionMs: settings.archivedRetentionMs } : {}),
  ...(settings.permissionTimeoutMs !== undefined ? { permissionTimeoutMs: settings.permissionTimeoutMs } : {}),
  dataDir: path.join(home, "host"),
  modelRuntime,
  ...(thinkingLevel ? { thinkingLevel } : {}),
  resolveModel: (providerModel) => {
    const [providerId, ...rest] = providerModel.split("/");
    const model = modelRuntime.getModel(providerId!, rest.join("/"));
    if (!model) throw new AgentInputError(`Unknown model ${providerModel}`);
    return model as never;
  },
});
// What the host noted while loading (e.g. a corrupt state file moved aside), then everything live.
for (const line of host.log) log(`host ${line}`);
host.onLog((line) => log(`host ${line}`));

// Routes plugins and sources add to the API. `auth: "none"` ones check their own credentials.
type CustomRoute = { handler: (r: RouteRequest) => Promise<RouteResponse> | RouteResponse; auth: "admin" | "none" };
const routes = new Map<string, CustomRoute>();
const http: RouteRegistrar = {
  route(method, pathname, handler, options) {
    const key = `${method.toUpperCase()} ${pathname}`;
    if (routes.has(key)) throw new Error(`route ${key} is taken`);
    const route: CustomRoute = { handler, auth: options.auth };
    routes.set(key, route);
    // Only its own: a route registered again under the same key after this one stays.
    return () => {
      if (routes.get(key) === route) routes.delete(key);
    };
  },
};
const events = await createEventLayer({
  agents: createAgentApi(host),
  hooks: { on: (name, handler) => host.addHook(name, handler as (payload: unknown) => unknown) },
  dataDir: path.join(home, "events"),
  http,
  log,
});

const peerManager = new PeerManager({
  home,
  localNodeId: nodeId,
  host,
  events,
  initialPeers: settings.peers,
  log,
});

// A plugin that fails to load or start ends the start here, before anything is recovered.
const plugins = createPluginRuntime({
  host,
  events,
  http,
  peers: peerManager.api,
  node: { id: nodeId, name: nodeName },
  pluginsDir: path.join(home, "plugins"),
  log,
});
const envPlugins = process.env.PIMON_PLUGINS ? JSON.parse(process.env.PIMON_PLUGINS) : undefined;
const pluginManager = new PluginManager({
  home,
  runtime: plugins,
  envOverride: envPlugins,
  baseDir: envPlugins ? process.cwd() : home,
});
try {
  const loaded = await pluginManager.loadInitial();
  log(`plugins: ${loaded.length ? loaded.join(", ") : "none"}`);
  peerManager.start();
  await events.startSources();
  // With every plugin's hooks in place: re-deliver what a crash cut off, end or resume dead turns.
  const recovered = await host.recover();
  log(`recovered: ${JSON.stringify(recovered)}`);
  // Then hourly (the host's own timer). A failure here (a file another process holds, on Windows)
  // must not stop the daemon from starting.
  try {
    host.pruneArchived();
  } catch (error) {
    log(`prune failed: ${error instanceof Error ? error.message : String(error)}`);
  }
} catch (error) {
  // Everything started so far stops cleanly before the start fails.
  server.close();
  webhookServer?.close();
  peerManager.stop();
  events.stop();
  await plugins.stop();
  throw error;
}
ready = true;

// ---- control API
const MAX_BODY_BYTES = 1_000_000;
/** The unauthenticated webhook listener reads at most this much of a body. */
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

class TooLarge extends Error {}

/** A request the caller got wrong (status 400/404), answered with its message. */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * The request body's bytes, at most `maxBytes`. A larger one is read to its end and discarded (up to
 * 8x the limit, so the 413 reaches a client still sending), past that the connection is destroyed.
 */
async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes * 8) {
      req.destroy();
      throw new TooLarge("too large");
    }
    if (size <= maxBytes) chunks.push(chunk);
  }
  if (size > maxBytes) throw new TooLarge("too large");
  return Buffer.concat(chunks);
}

/** The JSON body (`{}` when empty); malformed JSON is a 400. */
async function body(req: IncomingMessage): Promise<unknown> {
  // One decode: a multi-byte character split across chunks stays whole.
  const raw = (await readBody(req)).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
}

/** The JSON body checked against `schema`; a mismatch is a 400 naming the bad fields. */
async function bodyOf<T extends z.ZodType>(req: IncomingMessage, schema: T): Promise<z.output<T>> {
  const parsed = schema.safeParse(await body(req));
  if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
  return parsed.data;
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
}

const JsonObject = z.record(z.string(), z.unknown());
const Images = z.array(z.object({ mimeType: z.string().min(1), data: z.string() })).optional();
const CreateAgentBody = z.object({
  model: z.string().min(1),
  cwd: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  parentId: z.string().optional(),
  title: z.string().nullable().optional(),
  background: z.boolean().optional(),
  prompt: z.string().optional(),
  metadata: JsonObject.optional(),
  labels: z.record(z.string(), z.string()).optional(),
  modeId: z.string().min(1).optional(),
  thinkingLevel: z.string().min(1).optional(),
  systemPrompt: z.object({ mode: z.enum(["replace", "append"]), text: z.string() }).optional(),
  systemPromptBase: z.enum(SYSTEM_PROMPT_BASES).optional(),
  compaction: z.boolean().optional(),
  gateReads: z.boolean().optional(),
  disabledTools: z.array(z.string()).optional(),
  skillPaths: z.array(z.string()).optional(),
  // Checked (and sanitized) by the host, which plugin callers reach without this schema.
  mcpServers: z.custom<Record<string, McpServerSpec>>(() => true).optional(),
  options: JsonObject.optional(),
  // `tools` / `extensions` are functions and cannot arrive over HTTP: unknown keys are dropped.
});
// Only the fields checked here; the host validates the rest (`passthrough` keeps them).
const UpdateAgentBody = z.object({ systemPromptBase: z.enum(SYSTEM_PROMPT_BASES).nullable().optional() }).passthrough();
const SendBody = z.object({
  text: z.string().min(1, "text must be a non-empty string"),
  behavior: z.enum(["steer", "queue", "interrupt"]).optional(),
  images: Images,
});
const PermissionBody = z.object({ behavior: z.enum(["allow", "deny"]), message: z.string().optional() }).passthrough();

const tokenBytes = Buffer.from(`Bearer ${token}`);
function isAdmin(req: IncomingMessage): boolean {
  const given = Buffer.from(req.headers.authorization ?? "");
  return given.length === tokenBytes.length && timingSafeEqual(given, tokenBytes);
}

/** A comment line this often keeps idle streams open through proxies and tunnels. */
const SSE_KEEPALIVE_MS = 20_000;
/** Bytes a stream may have queued for a slow client before it is cut. */
const SSE_MAX_BUFFERED = 1_000_000;
/** Events a reconnecting `/events/stream` client gets replayed at most. */
const REPLAY_LIMIT = 1000;
/** `GET /events/log?limit=` at most. */
const EVENT_LOG_MAX = 10_000;

type SseWrite = (data: unknown, event?: string, id?: string) => void;

/** An SSE stream on `res`; writes after the client left are dropped. Returns the abort signal. */
function openSse(res: ServerResponse, status = 200): { write: SseWrite; signal: AbortSignal } {
  res.writeHead(status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  // Headers out now: a client waits for them before it sees the stream at all.
  res.flushHeaders();
  const closed = new AbortController();
  const raw = (text: string) => {
    if (closed.signal.aborted || res.destroyed || res.writableEnded) return;
    // A client that does not read: drop it rather than buffer without bound (it reconnects with Last-Event-ID).
    if (res.writableLength > SSE_MAX_BUFFERED) {
      res.destroy();
      closed.abort();
      return;
    }
    try {
      res.write(text);
    } catch {
      closed.abort();
    }
  };
  const keepalive = setInterval(() => raw(": keepalive\n\n"), SSE_KEEPALIVE_MS);
  keepalive.unref();
  closed.signal.addEventListener("abort", () => clearInterval(keepalive), { once: true });
  // `res` close, not `req`: the request closes as soon as its body has been read.
  res.on("close", () => closed.abort());
  if (res.destroyed || res.writableEnded) closed.abort();
  // A newline in the event name or id would start a new SSE field; stripped before the emptiness check.
  const field = (name: string, value?: string) => {
    const clean = value?.replace(/[\r\n\0]/g, "");
    return clean ? `${name}: ${clean}\n` : "";
  };
  const write: SseWrite = (data, event, id) => raw(`${field("id", id)}${field("event", event)}data: ${JSON.stringify(data)}\n\n`);
  return { write, signal: closed.signal };
}

function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function stats() {
  const agents = [...host.agents.values()];
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    uptimeS: Math.round(process.uptime()),
    agents: agents.length,
    active: agents.filter((a) => !a.archivedAt).length,
    running: agents.filter((a) => a.status === "running").length,
    slotsInUse: host.slotsInUse(),
    liveSessions: host.liveCount(),
    pendingPermissions: agents.reduce((n, a) => n + a.pendingPermissions.length, 0),
    outbox: agents.reduce((n, a) => n + (a.outbox?.length ?? 0), 0),
    rssMb: Math.round(memory.rss / 1e6),
    heapUsedMb: Math.round(memory.heapUsed / 1e6),
    uncaught,
  };
}

/** The agent's id, or a 404. */
function requireAgent(id: string): string {
  if (!host.agents.has(id)) throw new HttpError(404, `Agent ${id} not found`);
  return id;
}

/** A configured peer's name, or a 404. */
function requirePeer(name: string): string {
  if (!peerManager.get(name)) throw new HttpError(404, `no such peer ${name}`);
  return name;
}

/** `?name=` as an integer within [min, max], or `fallback` when absent. */
function intParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const text = params.get(name);
  if (text === null) return fallback;
  const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be an integer ${min}..${max}`);
  return n;
}

/** `?since=` as epoch ms (finite, not negative), or undefined when absent. */
function epochParam(params: URLSearchParams, name: string): number | undefined {
  const text = params.get(name);
  if (text === null) return undefined;
  const n = text.trim() === "" ? NaN : Number(text);
  if (!Number.isFinite(n) || n < 0 || Number.isNaN(new Date(n).getTime())) throw new HttpError(400, `${name} must be epoch ms`);
  return n;
}

const PLUGIN_CONTROLS = new Set(["enable", "disable", "reload"]);

/** `webhookOnly`: the webhook listener, which serves the unauthenticated `/hook/*` routes and nothing else. */
async function handle(req: IncomingMessage, res: ServerResponse, webhookOnly = false): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let parts: string[];
    try {
      parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch (error) {
      if (error instanceof URIError) return send(res, 400, { error: "bad percent-encoding in path" });
      throw error;
    }
    const method = req.method ?? "GET";
    // The daemon's own `/plugins/<name>/{enable,disable,reload}` come before any custom route.
    const pluginControl = method === "POST" && parts[0] === "plugins" && parts.length === 3 && PLUGIN_CONTROLS.has(parts[2]!);
    // With a webhook listener, `/hook/*` is served there and only there.
    const served = webhookServer ? webhookOnly === url.pathname.startsWith("/hook/") : true;
    const custom = served && !pluginControl ? routes.get(`${method} ${url.pathname}`) : undefined;
    if (webhookOnly && custom?.auth !== "none") return send(res, 404, { error: "not found" });
    const admin = isAdmin(req);
    if (custom) {
      if (custom.auth === "admin" && !admin) return send(res, 401, { error: "unauthorized" });
      const rawBody = await readBody(req, webhookOnly ? MAX_WEBHOOK_BODY_BYTES : MAX_BODY_BYTES);
      const result = await custom.handler({
        method,
        path: url.pathname,
        headers: req.headers,
        query: url.searchParams,
        body: rawBody.toString("utf8"),
        rawBody,
      });
      if ("sse" in result) {
        const stream = openSse(res, result.status ?? 200);
        if (stream.signal.aborted) return;
        const failed = (error: unknown) => {
          log(`route ${method} ${url.pathname} sse failed: ${error instanceof Error ? error.message : String(error)}`);
          if (!res.writableEnded) res.end();
        };
        // A handler may be async: its rejection ends the stream instead of going unhandled.
        try {
          Promise.resolve(result.sse(stream.write, stream.signal) as unknown).catch(failed);
        } catch (error) {
          failed(error);
        }
        return;
      }
      return send(res, result.status, result.body);
    }
    if (!admin) return send(res, 401, { error: "unauthorized" });

    if (method === "GET" && url.pathname === "/health") {
      // `?gc=1` (with node --expose-gc) measures the heap after a full collection.
      if (url.searchParams.get("gc") === "1") (globalThis as { gc?: () => void }).gc?.();
      return send(res, 200, stats());
    }
    if (method === "GET" && url.pathname === "/node") {
      return send(res, 200, {
        id: nodeId,
        name: nodeName,
        sdkVersion: PLUGIN_SDK_VERSION,
        apiVersion: PLUGIN_API_VERSION,
        plugins: plugins.names(),
        peerCount: peerManager.list().length,
      });
    }
    if (method === "POST" && url.pathname === "/shutdown") {
      send(res, 200, { ok: true });
      setImmediate(() => void shutdown("API"));
      return;
    }

    // ---- plugin management (live add/remove/enable/disable/hot-reload)
    if (method === "GET" && url.pathname === "/plugins") {
      return send(res, 200, pluginManager.list());
    }
    if (method === "POST" && url.pathname === "/plugins") {
      const input = await bodyOf(req, z.object({ module: z.string().trim().min(1, "module is required"), options: JsonObject.optional(), enabled: z.boolean().optional() }));
      return send(res, 200, await pluginManager.add(input));
    }
    if (parts[0] === "plugins" && parts[1] && !parts[2] && method === "DELETE") {
      return send(res, 200, { removed: await pluginManager.remove(parts[1]) });
    }
    if (pluginControl) {
      const pluginName = parts[1]!;
      if (!pluginManager.has(pluginName)) throw new HttpError(404, `Unknown plugin "${pluginName}"`);
      if (parts[2] === "enable") return send(res, 200, await pluginManager.enable(pluginName));
      if (parts[2] === "disable") return send(res, 200, await pluginManager.disable(pluginName));
      return send(res, 200, await pluginManager.reload(pluginName));
    }

    // ---- daemon-to-daemon peers & federation
    if (method === "GET" && url.pathname === "/peers") {
      return send(res, 200, peerManager.list());
    }
    if (method === "POST" && url.pathname === "/peers") {
      return send(res, 200, peerManager.add((await body(req)) as never));
    }
    if (parts[0] === "peers" && parts[1] && !parts[2] && method === "DELETE") {
      return send(res, 200, { removed: peerManager.remove(parts[1]) });
    }
    if (parts[0] === "peers" && parts[1] && parts[2] === "ping" && !parts[3] && method === "POST") {
      return send(res, 200, await peerManager.ping(requirePeer(parts[1])));
    }
    if (method === "GET" && url.pathname === "/federation/agents") {
      const all = url.searchParams.get("all") === "1";
      return send(res, 200, await peerManager.federationAgents({ includeArchived: all }));
    }
    if (method === "GET" && url.pathname === "/federation/models") {
      const provider = url.searchParams.get("provider") ?? undefined;
      return send(res, 200, await peerManager.federationModels(provider));
    }
    if (parts[0] === "peers" && parts[1] && parts[2]) {
      const peerName = requirePeer(parts[1]);
      const client = peerManager.client(peerName);
      if (method === "GET" && parts[2] === "health" && !parts[3]) {
        return send(res, 200, await client.health());
      }
      if (method === "GET" && parts[2] === "models" && !parts[3]) {
        return send(res, 200, await client.models(url.searchParams.get("provider") ?? undefined));
      }
      if (method === "POST" && parts[2] === "rpc" && parts[3] && !parts[4]) {
        return send(res, 200, (await client.rpc(parts[3], await body(req))) ?? null);
      }
      if (parts[2] === "agents") {
        if (method === "GET" && parts[3] === "stream" && !parts[4]) {
          const agentId = url.searchParams.get("agentId") ?? undefined;
          const stream = openSse(res);
          if (stream.signal.aborted) return;
          void (async () => {
            try {
              for await (const event of client.agents.stream({ agentId, signal: stream.signal })) {
                stream.write(event, event.type);
              }
            } catch (error) {
              // The local client leaving aborts the upstream stream; anything else is the peer's failure.
              if (!stream.signal.aborted) log(`peer ${peerName} agent stream ended: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (!res.writableEnded) res.end();
          })();
          return;
        }
        if (method === "GET" && !parts[3]) {
          return send(res, 200, await client.agents.list({ includeArchived: url.searchParams.get("all") === "1" }));
        }
        if (method === "POST" && !parts[3]) {
          return send(res, 200, await client.agents.create(await bodyOf(req, CreateAgentBody)));
        }
        if (parts[3] && !parts[4] && method === "GET") {
          const agent = await client.agents.get(parts[3]);
          return agent ? send(res, 200, agent) : send(res, 404, { error: "no such agent" });
        }
        if (parts[3] && !parts[4] && method === "PATCH") {
          return send(res, 200, await client.agents.update(parts[3], await bodyOf(req, UpdateAgentBody)));
        }
        if (parts[3] && !parts[4] && method === "DELETE") {
          return send(res, 200, await client.agents.delete(parts[3]));
        }
        if (parts[3] && parts[4] && method === "POST") {
          const remoteAgentId = parts[3];
          if (parts[4] === "send" && !parts[5]) {
            const input = await bodyOf(req, SendBody);
            const sent = await client.agents.send(remoteAgentId, input.text, {
              ...(input.behavior ? { behavior: input.behavior } : {}),
              ...(input.images ? { images: input.images } : {}),
            });
            return send(res, 200, { ...sent, ok: true });
          }
          if (parts[4] === "archive" && !parts[5]) return send(res, 200, await client.agents.archive(remoteAgentId));
          if (parts[4] === "unarchive" && !parts[5]) return send(res, 200, await client.agents.unarchive(remoteAgentId));
          if (parts[4] === "abort" && !parts[5]) {
            await client.agents.abort(remoteAgentId);
            return send(res, 200, { ok: true });
          }
          if (parts[4] === "permissions" && parts[5] && !parts[6]) {
            await client.agents.answerPermission(remoteAgentId, parts[5], await bodyOf(req, PermissionBody));
            return send(res, 200, { ok: true });
          }
        }
      }
    }
    if (method === "GET" && url.pathname === "/agents/stream") {
      // Live agent events (`event: <type>`), optionally for one agent.
      const agentId = url.searchParams.get("agentId");
      const stream = openSse(res);
      if (stream.signal.aborted) return;
      const stop = host.subscribe((event) => {
        if (!agentId || event.agentId === agentId) stream.write(event, event.type);
      });
      stream.signal.addEventListener("abort", stop, { once: true });
      return;
    }
    if (method === "GET" && url.pathname === "/agents") {
      return send(res, 200, host.list({ includeArchived: url.searchParams.get("all") === "1" }));
    }
    if (method === "POST" && url.pathname === "/agents") {
      return send(res, 200, await host.createAgent(await bodyOf(req, CreateAgentBody)));
    }
    if (method === "GET" && url.pathname === "/models") {
      const provider = url.searchParams.get("provider") ?? undefined;
      return send(
        res,
        200,
        modelRuntime.getModels(provider).map((m) => toModelInfo(m)),
      );
    }
    // Idempotent: deleting an agent that is gone answers `{ deleted: false }`.
    if (parts[0] === "agents" && parts[1] && !parts[2] && method === "DELETE") return send(res, 200, await host.delete(parts[1]));
    if (parts[0] === "agents" && parts[1]) {
      const id = requireAgent(parts[1]);
      if (!parts[2] && method === "GET") {
        return send(res, 200, { ...host.info(id), session: host.inspect(id), timeline: host.timeline(id) });
      }
      if (parts[2] === "timeline" && !parts[3] && method === "GET") return send(res, 200, host.timeline(id));
      if (parts[2] === "messages" && !parts[3] && method === "GET") return send(res, 200, host.messagesOf(id));
      if (!parts[2] && method === "PATCH") return send(res, 200, await host.updateAgent(id, await bodyOf(req, UpdateAgentBody)));
      if (parts[2] && method === "POST") {
        if (parts[2] === "send" && !parts[3]) {
          const input = await bodyOf(req, SendBody);
          const sent = await host.send(id, input.text, {
            activeTurnBehavior: input.behavior ?? "steer",
            ...(input.images ? { images: input.images } : {}),
          });
          return send(res, 200, { ok: true, ...sent });
        }
        if (parts[2] === "archive" && !parts[3]) return send(res, 200, await host.archive(id));
        if (parts[2] === "unarchive" && !parts[3]) return send(res, 200, await host.unarchive(id));
        if (parts[2] === "abort" && !parts[3]) {
          await host.abort(id);
          return send(res, 200, { ok: true });
        }
        if (parts[2] === "permissions" && parts[3] && !parts[4]) {
          const requestId = parts[3];
          const input = await bodyOf(req, PermissionBody);
          if (!host.info(id)!.pendingPermissions.some((p) => p.id === requestId)) {
            return send(res, 404, { error: `no pending request ${requestId} on ${id}` });
          }
          await host.answerPermission(id, requestId, input);
          return send(res, 200, { ok: true });
        }
      }
    }
    if (method === "POST" && parts[0] === "rpc" && parts[1] && !parts[2]) {
      if (!plugins.hasRpc(parts[1])) return send(res, 404, { error: `No RPC ${parts[1]}` });
      return send(res, 200, (await plugins.rpc.call(parts[1], await body(req))) ?? null);
    }
    if (method === "GET" && url.pathname === "/events/log") {
      const topic = url.searchParams.get("topic") ?? undefined;
      if (topic !== undefined && !isTopicPattern(topic)) return send(res, 400, { error: "invalid topic pattern" });
      return send(res, 200, events.eventLog.query({
        topic,
        since: epochParam(url.searchParams, "since"),
        limit: intParam(url.searchParams, "limit", 200, 1, EVENT_LOG_MAX),
      }));
    }
    if (url.pathname === "/schedules" && method === "GET") return send(res, 200, events.scheduler.list());
    if (url.pathname === "/schedules" && method === "POST") return send(res, 200, events.scheduler.add((await body(req)) as never));
    if (parts[0] === "schedules" && parts[1] && !parts[2] && method === "DELETE") {
      return send(res, 200, { removed: events.scheduler.remove(parts[1], url.searchParams.get("owner") ?? undefined) });
    }
    if (method === "POST" && url.pathname === "/events/publish") {
      // The person's own events (e.g. from scripts).
      const input = (await body(req)) as { topic?: unknown; payload?: unknown };
      // A concrete topic: wildcards belong in patterns, not in an event's own topic.
      if (typeof input.topic !== "string" || !input.topic || /[+#]/.test(input.topic)) {
        return send(res, 400, { error: "topic must be a non-empty string without + or #" });
      }
      const event = events.bus.publish({ topic: input.topic, source: "api", trust: "owner", payload: (input.payload ?? null) as never });
      return send(res, 200, event);
    }
    if (method === "GET" && url.pathname === "/events/stream") {
      // Bus events (`id: <event id>`, `event: bus`), optionally by topic pattern; a reconnecting client
      // (`Last-Event-ID`, or `?after=<id>` / `?since=<ms>`) first gets what it missed from the log.
      const topic = url.searchParams.get("topic") ?? "#";
      if (!isTopicPattern(topic)) return send(res, 400, { error: "invalid topic pattern" });
      const header = req.headers["last-event-id"];
      const after = (typeof header === "string" && header) || url.searchParams.get("after");
      const sinceMs = epochParam(url.searchParams, "since");
      const stream = openSse(res);
      if (stream.signal.aborted) return;
      const write = (event: BusEvent) => stream.write(event, "bus", event.id);
      // Subscribed before the log is read; what arrives meanwhile waits and then follows the replay,
      // without the events the replay already had.
      let held: BusEvent[] | null = [];
      const stop = events.bus.subscribe(topic, (event) => (held ? held.push(event) : write(event)));
      stream.signal.addEventListener("abort", stop, { once: true });
      let replay: BusEvent[] = [];
      // `gap`: the client may have missed events (its id is gone from the log, or more than REPLAY_LIMIT came after it).
      let gap: "unknown-id" | "truncated" | undefined;
      if (after) {
        // The in-memory ring first: a live reconnect needs no disk scan.
        const ring = events.bus.recent("#", Number.MAX_SAFE_INTEGER);
        const at = ring.findIndex((event) => event.id === after);
        if (at >= 0) {
          const tail = ring.slice(at + 1).filter((event) => topicMatches(topic, event.topic));
          if (tail.length > REPLAY_LIMIT) gap = "truncated";
          replay = tail.slice(-REPLAY_LIMIT);
        } else {
          const found = events.eventLog.sinceId(after, { topic, limit: REPLAY_LIMIT });
          if (!found) gap = "unknown-id";
          else {
            replay = found.events;
            if (found.truncated) gap = "truncated";
          }
        }
      } else if (sinceMs !== undefined) {
        const found = events.eventLog.query({ topic, since: sinceMs, limit: REPLAY_LIMIT + 1 });
        if (found.length > REPLAY_LIMIT) gap = "truncated";
        replay = found.slice(-REPLAY_LIMIT);
      }
      if (gap) stream.write({ reason: gap }, "gap");
      const replayed = new Set(replay.map((event) => event.id));
      for (const event of replay) write(event);
      for (const event of held) if (!replayed.has(event.id)) write(event);
      held = null;
      return;
    }
    if (method === "GET" && url.pathname === "/events") {
      const stream = openSse(res);
      if (stream.signal.aborted) return;
      const stop = host.onLog((line) => stream.write(line));
      stream.signal.addEventListener("abort", stop, { once: true });
      return;
    }
    send(res, 404, { error: "not found" });
  } catch (error) {
    // Headers already out (an SSE stream): the status cannot change any more.
    if (res.headersSent) res.end();
    else if (error instanceof TooLarge) send(res, 413, { error: "too large" });
    else if (webhookOnly) {
      // Unauthenticated listener: nothing about the failure goes back to the caller.
      log(`webhook request failed: ${error instanceof Error ? error.message : String(error)}`);
      send(res, 500, { error: "internal error" });
    } else if (error instanceof HttpError || error instanceof PimonClientError) {
      send(res, error.status, { error: error.message });
    } else if (error instanceof z.ZodError) {
      // Input checked further down (schedules, peers, plugin entries).
      send(res, 400, { error: zodMessage(error) });
    } else if (error instanceof AgentConflictError) {
      send(res, 409, { error: error.message });
    } else if (error instanceof AgentInputError || error instanceof ScheduleInputError) {
      send(res, 400, { error: error.message });
    } else send(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
}

// ---- shutdown
/** Past this a shutdown that hangs (a plugin's stop, a session that will not close) exits anyway. */
const SHUTDOWN_FORCE_MS = 15_000;
let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${signal}: stopping`);
  setTimeout(() => {
    log(`shutdown did not finish within ${SHUTDOWN_FORCE_MS}ms; exiting`);
    process.exit(1);
  }, SHUTDOWN_FORCE_MS).unref();
  try {
    server.close();
    webhookServer?.close();
    peerManager.stop();
    // Before any plugin stops: a durable hook fired from here on (a turn the shutdown aborts) stays
    // journaled for the next start instead of counting as delivered to plugins already gone.
    host.holdHooks();
    await plugins.stop();
    events.stop();
    await host.shutdown();
    log("stopped");
  } catch (error) {
    process.exitCode = 1;
    log(`shutdown failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  } finally {
    logFile.end(() => process.exit());
    // Never hang on the log either.
    setTimeout(() => process.exit(), 2000).unref();
  }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
