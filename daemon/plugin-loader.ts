// Plugins: loaded from `$PIMON_HOME/settings.json` (`plugins`), checked for SDK compatibility,
// and started with a `PluginContext` (sdk/plugin.ts) built over the host, event layer, and peer
// manager. Plugins are named by path, `file:` URL, or package; per-plugin lifecycle, dynamic
// add/enable/disable/remove, and hot reload (ESM cache-busted re-import).
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { EventLayer } from "../events/index.ts";
import type { RouteRegistrar } from "../events/sources.ts";
import { createAgentApi, type PiAgentHost } from "../host/pi-agent-host.ts";
import { isInside, realLocation } from "../host/tool-requests.ts";
import type { ManagedPluginStatus } from "../sdk/client.ts";
import {
  PLUGIN_API_VERSION,
  PLUGIN_SDK_VERSION,
  type DaemonNodeInfo,
  type ModelsApi,
  type PeerApi,
  type PimonProviderOptions,
  type PimonPlugin,
  type PluginContext,
  type PluginHandle,
  type ProviderInfo,
  type RpcApi,
  type RpcContext,
  type SystemPromptBase,
} from "../sdk/plugin.ts";
import { KeyedMutex } from "../shared/async.ts";
import { RESERVED_PLUGIN_ROUTE_SEGMENTS, WINDOWS_RESERVED } from "../shared/constants.ts";
import { errorMessage } from "../shared/errors.ts";
import { stripBom, writeAtomicJson } from "../shared/fs.ts";
import { toModelInfo } from "./model-info.ts";
import { NOOP_PEER_API } from "./peers.ts";
import { NAME, resolvePluginFile } from "./plugin-resolve.ts";

export { resolvePluginFile, toModelInfo };

const PluginEntrySchema = z.union([
  z.string().min(1),
  z.object({
    module: z.string().min(1),
    options: z.record(z.string(), z.unknown()).default({}),
    enabled: z.boolean().default(true),
  }),
]);
export const PluginList = z.array(PluginEntrySchema).default([]);
export type PluginEntry = z.input<typeof PluginEntrySchema>;
export type NormalizedPluginEntry = { module: string; options: Record<string, unknown>; enabled: boolean };

const RPC_NAME = /^[a-z][a-z0-9._-]*$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const NO_HTTP: RouteRegistrar = {
  route() {
    throw new Error("this daemon has no HTTP API");
  },
};

/** Compares two semver strings (`1.2.3`, `1.2.3-alpha.1`; build metadata ignored); returns -1, 0, or 1. */
export function compareSemver(a: string, b: string): number {
  const ma = SEMVER.exec(a);
  const mb = SEMVER.exec(b);
  if (!ma) throw new Error(`Invalid semver: ${JSON.stringify(a)}`);
  if (!mb) throw new Error(`Invalid semver: ${JSON.stringify(b)}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  // A prerelease sorts before its release; prereleases compare field by field (semver 11.4).
  const pa = ma[4]?.split(".");
  const pb = mb[4]?.split(".");
  if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** A plugin's directories outside its data directory (`..`, absolute, through a symlink) are refused. */
export function resolveExceptions(dataDir: string, entries: unknown): string[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new Error("protectedExceptions must be an array of paths");
  const baseResolved = path.resolve(dataDir);
  const root = realLocation(baseResolved);
  // Validate every entry BEFORE creating any directories so a later invalid entry leaves no stray dirs.
  const validated = entries.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) throw new Error(`protectedExceptions: bad path ${JSON.stringify(entry)}`);
    const resolved = path.resolve(dataDir, entry);
    if (
      path.isAbsolute(entry) ||
      resolved === baseResolved ||
      !isInside(resolved, baseResolved) ||
      !isInside(realLocation(resolved), root) ||
      realLocation(resolved) === root
    ) {
      throw new Error(`protectedExceptions: ${entry} is outside the plugin's data directory`);
    }
    return resolved;
  });
  for (const dir of validated) mkdirSync(dir, { recursive: true });
  return validated;
}

/** A plugin route's path, checked to stay under `/plugins/<name>/`. */
export function pluginRoutePath(pluginName: string, pathname: string): string {
  if (typeof pathname !== "string" || /[?#\\\0]/.test(pathname)) throw new Error(`plugin ${pluginName}: bad route path ${JSON.stringify(pathname)}`);
  const segments = pathname.split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) throw new Error(`plugin ${pluginName}: bad route path ${JSON.stringify(pathname)}`);
  const base = `/plugins/${pluginName}`;
  const full = path.posix.normalize(`${base}/${segments.join("/")}`);
  if (segments.length === 0 || !full.startsWith(`${base}/`)) throw new Error(`plugin ${pluginName}: bad route path ${JSON.stringify(pathname)}`);
  if (segments.length === 1 && RESERVED_PLUGIN_ROUTE_SEGMENTS.has(segments[0]!)) {
    throw new Error(`plugin ${pluginName}: route path ${JSON.stringify(pathname)} is reserved for the daemon's plugin controls`);
  }
  return full;
}

function checkPlugin(value: unknown, where: string): PimonPlugin {
  const plugin = value as Partial<PimonPlugin> | null;
  if (!plugin || typeof plugin !== "object") throw new Error(`${where} has no plugin export (default or \`plugin\`)`);
  if (plugin.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(`${where}: apiVersion must be ${PLUGIN_API_VERSION}, not ${String(plugin.apiVersion)}`);
  }
  if (typeof plugin.name !== "string" || !NAME.test(plugin.name) || WINDOWS_RESERVED.test(plugin.name)) {
    throw new Error(`${where}: bad plugin name ${JSON.stringify(plugin.name)}`);
  }
  if (plugin.minSdkVersion !== undefined) {
    if (typeof plugin.minSdkVersion !== "string" || !SEMVER.test(plugin.minSdkVersion)) {
      throw new Error(`${where}: invalid minSdkVersion ${JSON.stringify(plugin.minSdkVersion)}`);
    }
    if (compareSemver(PLUGIN_SDK_VERSION, plugin.minSdkVersion) < 0) {
      throw new Error(
        `${where}: requires pimon SDK >= ${plugin.minSdkVersion}, but running SDK is ${PLUGIN_SDK_VERSION}`,
      );
    }
  }
  if (typeof plugin.start !== "function") throw new Error(`${where}: start is not a function`);
  return plugin as PimonPlugin;
}

type StreamFnLike = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

/**
 * Proxies a provider object so only `stream` and `streamSimple` are wrapped while preserving
 * private fields (`#field`), mutable instance state, and bound methods on the original instance.
 */
function wrapProviderStream<T extends Record<string, unknown>>(
  provider: T,
  wrap: (fn: StreamFnLike) => StreamFnLike,
): T {
  const wrappedStream = typeof provider.stream === "function" ? wrap(provider.stream as StreamFnLike) : undefined;
  const wrappedSimple = typeof provider.streamSimple === "function" ? wrap(provider.streamSimple as StreamFnLike) : undefined;
  return new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "stream" && wrappedStream) return wrappedStream;
      if (prop === "streamSimple" && wrappedSimple) return wrappedSimple;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Wraps a native Pi provider's `stream` / `streamSimple` so each call sees the agent's `cwd`:
 *  - forwards `options.cwd` for providers that accept it explicitly
 *  - scopes `process.cwd()` across the synchronous entry of `stream` / `streamSimple` so
 *    external CLI-backed providers that read `process.cwd()` before their first `await`
 *    launch their worker in the agent's `cwd`.
 */
export function withSessionCwd<T extends Record<string, unknown>>(
  provider: T,
  resolveCwd: (sessionId: string | undefined) => string | undefined,
): T {
  return wrapProviderStream(provider, (fn) =>
    function wrappedStream(model, context, options) {
      const explicitCwd = typeof options?.cwd === "string" && options.cwd ? options.cwd : undefined;
      const sessionId = typeof options?.sessionId === "string" ? options.sessionId : undefined;
      const cwd = explicitCwd ?? resolveCwd(sessionId);
      if (!cwd) return fn.call(provider, model, context, options);
      const nextOptions = explicitCwd ? options : { ...(options ?? {}), cwd };
      const origCwd = process.cwd;
      process.cwd = () => cwd;
      try {
        return fn.call(provider, model, context, nextOptions);
      } finally {
        process.cwd = origCwd;
      }
    },
  );
}

/**
 * Wraps a native Pi provider's `stream` / `streamSimple` so a session-scoped call (one with
 * `options.sessionId` of an open session) gets `options.pimon.systemPromptBase` (`PimonProviderOptions`).
 * Calls without a known session pass through untouched. Synchronous, so `withSessionCwd`'s scope holds.
 */
export function withSessionPromptBase<T extends Record<string, unknown>>(
  provider: T,
  resolveBase: (sessionId: string | undefined) => SystemPromptBase | undefined,
): T {
  return wrapProviderStream(provider, (fn) =>
    function wrappedStream(model, context, options) {
      const sessionId = typeof options?.sessionId === "string" ? options.sessionId : undefined;
      const systemPromptBase = resolveBase(sessionId);
      if (!systemPromptBase) return fn.call(provider, model, context, options);
      const prev = options?.pimon && typeof options.pimon === "object" ? (options.pimon as PimonProviderOptions) : undefined;
      const pimon = { ...prev, systemPromptBase };
      return fn.call(provider, model, context, { ...options, pimon });
    },
  );
}

function createModelsApi(
  modelRuntime: ModelRuntime,
  resolveSessionCwd: (sessionId: string | undefined) => string | undefined,
  resolveSessionPromptBase: (sessionId: string | undefined) => SystemPromptBase | undefined,
  track: (dispose: () => unknown) => () => void,
): ModelsApi {
  return {
    list: (providerId) => modelRuntime.getModels(providerId).map(toModelInfo),
    available: async (providerId) => (await modelRuntime.getAvailable(providerId)).map(toModelInfo),
    providers: (): ProviderInfo[] =>
      modelRuntime.getProviders().map((p) => {
        let modelCount = 0;
        try {
          modelCount = p.getModels().length;
        } catch {}
        return {
          id: p.id,
          name: p.name ?? p.id,
          configured: modelRuntime.hasConfiguredAuth(p.id),
          usingOAuth: modelRuntime.isUsingOAuth(p.id),
          supportsOAuth: Boolean((p as { auth?: { oauth?: unknown } }).auth?.oauth),
          modelCount,
        };
      }),
    refresh: async (options) => {
      await modelRuntime.refresh(options as never);
    },
    registerNativeProvider(provider) {
      const id = (provider as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || !id) throw new Error("Provider must have a non-empty string id");
      const wrapped = withSessionPromptBase(
        withSessionCwd(provider as Record<string, unknown>, resolveSessionCwd),
        resolveSessionPromptBase,
      );
      modelRuntime.registerNativeProvider(wrapped as never);
      return track(() => modelRuntime.unregisterProvider(id));
    },
    registerProvider(providerId, config) {
      modelRuntime.registerProvider(providerId, config as never);
      return track(() => modelRuntime.unregisterProvider(providerId));
    },
    async setApiKey(providerId, apiKey) {
      if (apiKey === null) await modelRuntime.removeRuntimeApiKey(providerId);
      else await modelRuntime.setRuntimeApiKey(providerId, apiKey);
    },
    async login(providerId, type, interaction, options) {
      if (!modelRuntime.getProvider(providerId)) throw new Error(`unknown provider "${providerId}"`);
      await modelRuntime.login(providerId, type, interaction as never, options as never);
      await modelRuntime.settleCredentialWrites();
    },
    async logout(providerId) {
      if (!modelRuntime.getProvider(providerId)) throw new Error(`unknown provider "${providerId}"`);
      await modelRuntime.logout(providerId);
      await modelRuntime.settleCredentialWrites();
    },
  };
}

export interface PluginRuntimeOptions {
  host: PiAgentHost;
  events: EventLayer;
  /** Plugins' routes go under `/plugins/<name>/`. */
  http?: RouteRegistrar;
  /** Daemon-to-daemon peer API handed to plugins via `ctx.peers`. */
  peers?: PeerApi;
  /** Identity of the local daemon node. */
  node?: DaemonNodeInfo;
  /** Each plugin's data directory is `<pluginsDir>/<name>`. */
  pluginsDir: string;
  log?: (line: string) => void;
}

export interface RunningPluginInfo {
  name: string;
  spec?: string;
  version?: string;
  description?: string;
  apiVersion: number;
  startedAt: string;
  reloads: number;
  options: Record<string, unknown>;
}

interface StartedPlugin {
  name: string;
  spec?: string;
  version?: string;
  description?: string;
  apiVersion: number;
  startedAt: string;
  reloads: number;
  options: Record<string, unknown>;
  handle: PluginHandle;
  abort: AbortController;
  dispose: () => void;
}

/** Plugin contexts over one host, the RPC registry, per-plugin hot reload, and reverse-order stop. */
export function createPluginRuntime(options: PluginRuntimeOptions) {
  const { host, events } = options;
  const log = options.log ?? (() => {});
  const peers = options.peers ?? NOOP_PEER_API;
  const node: DaemonNodeInfo = options.node ?? { id: "local", name: os.hostname() };
  const controller = new AbortController();
  const agents = createAgentApi(host);
  const handlers = new Map<string, { fn: (input: unknown, ctx: RpcContext) => unknown; signal: AbortSignal }>();
  const started: StartedPlugin[] = [];
  const lifecycleMutex = new KeyedMutex();

  function registerRpc(name: string, handler: (input: unknown, ctx: RpcContext) => unknown, signal: AbortSignal): () => void {
    if (!RPC_NAME.test(name)) throw new Error(`Bad RPC name: ${name}`);
    if (handlers.has(name)) throw new Error(`RPC ${name} is taken`);
    const entry = { fn: handler, signal };
    handlers.set(name, entry);
    return () => {
      if (handlers.get(name) === entry) handlers.delete(name);
    };
  }

  const rpc: RpcApi = {
    handle: (name, handler) => registerRpc(name, handler, controller.signal),
    async call<T = unknown>(name: string, input?: unknown): Promise<T> {
      const entry = handlers.get(name);
      if (!entry) throw new Error(`No RPC ${name}`);
      return (await entry.fn(input ?? {}, { signal: entry.signal })) as T;
    },
  };

  async function startUnlocked(
    plugin: PimonPlugin,
    pluginOptions: Record<string, unknown> = {},
    meta?: { spec?: string; reloads?: number },
  ): Promise<void> {
    checkPlugin(plugin, "plugin");
    if (controller.signal.aborted) throw new Error("plugin runtime is stopped");
    if (started.some((s) => s.name === plugin.name)) throw new Error(`plugin ${plugin.name} is loaded twice`);
    const dataDir = path.join(options.pluginsDir, plugin.name);
    mkdirSync(dataDir, { recursive: true });
    const base = options.http ?? NO_HTTP;
    const pluginAbort = new AbortController();
    const onDaemonAbort = () => pluginAbort.abort(controller.signal.reason);
    if (controller.signal.aborted) pluginAbort.abort(controller.signal.reason);
    else controller.signal.addEventListener("abort", onDaemonAbort, { once: true });

    // Everything the plugin registers through `ctx`, undone if its start fails (and after its stop).
    // Stored in a Set so manual disposals prune immediately instead of leaking across long runs.
    const disposers = new Set<() => void>([() => controller.signal.removeEventListener("abort", onDaemonAbort)]);
    let disposed = false;
    const track = (dispose: () => unknown): (() => void) => {
      if (disposed) {
        dispose();
        return () => {};
      }
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        disposers.delete(once);
        dispose();
      };
      disposers.add(once);
      return once;
    };
    const dispose = () => {
      disposed = true;
      const list = [...disposers].reverse();
      disposers.clear();
      for (const d of list) {
        try {
          d();
        } catch (error) {
          log(`plugin ${plugin.name} cleanup failed: ${errorMessage(error)}`);
        }
      }
    };
    const ctx: PluginContext = {
      agents: { ...agents, subscribe: (listener) => track(agents.subscribe(listener)) },
      models: createModelsApi(
        host.modelRuntime,
        (sessionId) => host.cwdForSession(sessionId),
        (sessionId) => host.promptBaseForSession(sessionId),
        track,
      ),
      hooks: { on: (name, handler) => track(host.addHook(name, handler as (payload: unknown) => unknown)) },
      rpc: { handle: (name, handler) => track(registerRpc(name, handler, pluginAbort.signal)), call: rpc.call },
      events: {
        ...events.api,
        subscribe: (pattern, listener) => track(events.api.subscribe(pattern, listener)),
        reserveTopics: (prefixes) => track(events.api.reserveTopics(prefixes)),
        grantTools: (predicate) => track(events.api.grantTools(predicate)),
        sources: {
          registerType: (type) => track(events.api.sources.registerType(type)),
          // A source a plugin starts stops with it. `| void` tolerates an event layer whose start resolves to nothing.
          start: async (config) => {
            const stop = await (events.api.sources.start(config) as Promise<(() => void) | void>);
            return track(typeof stop === "function" ? stop : () => {});
          },
        },
      },
      peers: {
        ...peers,
        // Remote subscriptions end with the plugin (stop, reload) like local ones.
        agents: (name) => {
          const proxy = peers.agents(name);
          return { ...proxy, subscribe: (listener, subscribeOptions) => track(proxy.subscribe(listener, subscribeOptions)) };
        },
      },
      http: {
        route: (method, pathname, handler, routeOptions) =>
          track(base.route(method, pluginRoutePath(plugin.name, pathname), handler, routeOptions)),
      },
      dataDir,
      sdkVersion: PLUGIN_SDK_VERSION,
      node,
      log: (line) => log(`${plugin.name} ${line}`),
      signal: pluginAbort.signal,
      options: pluginOptions,
    };
    let handle: PluginHandle;
    try {
      handle = ((await plugin.start(ctx)) ?? {}) as PluginHandle;
    } catch (error) {
      pluginAbort.abort();
      dispose();
      throw error;
    }
    if (controller.signal.aborted) {
      pluginAbort.abort();
      try {
        await handle.stop?.();
      } catch (stopErr) {
        log(`plugin ${plugin.name} failed to stop during shutdown rollback: ${errorMessage(stopErr)}`);
      } finally {
        dispose();
      }
      throw new Error("plugin runtime stopped while plugin was starting");
    }
    try {
      const exceptions = resolveExceptions(dataDir, handle.protectedExceptions);
      if (exceptions.length > 0) track(host.addProtectedExceptions(exceptions));
    } catch (error) {
      pluginAbort.abort();
      try {
        await handle.stop?.();
      } catch (stopErr) {
        log(`plugin ${plugin.name} failed to stop during rollback: ${errorMessage(stopErr)}`);
      } finally {
        dispose();
      }
      throw error;
    }
    started.push({
      name: plugin.name,
      spec: meta?.spec,
      version: plugin.version,
      description: plugin.description,
      apiVersion: plugin.apiVersion,
      startedAt: new Date().toISOString(),
      reloads: meta?.reloads ?? 0,
      options: pluginOptions,
      handle,
      abort: pluginAbort,
      dispose,
    });
  }

  async function stopOneUnlocked(name: string): Promise<boolean> {
    const idx = started.findIndex((s) => s.name === name);
    if (idx < 0) return false;
    const [entry] = started.splice(idx, 1);
    entry!.abort.abort();
    try {
      await entry!.handle.stop?.();
    } catch (error) {
      log(`plugin ${name} failed to stop: ${errorMessage(error)}`);
    }
    entry!.dispose();
    return true;
  }

  async function start(
    plugin: PimonPlugin,
    pluginOptions: Record<string, unknown> = {},
    meta?: { spec?: string; reloads?: number },
  ): Promise<void> {
    checkPlugin(plugin, "plugin");
    return lifecycleMutex.run(plugin.name, () => startUnlocked(plugin, pluginOptions, meta));
  }

  async function stopOne(name: string): Promise<boolean> {
    return lifecycleMutex.run(name, () => stopOneUnlocked(name));
  }

  async function reloadOne(
    name: string,
    loader: () => Promise<PimonPlugin>,
    pluginOptions?: Record<string, unknown>,
    spec?: string,
  ): Promise<RunningPluginInfo> {
    return lifecycleMutex.run(name, async () => {
      const existing = started.find((s) => s.name === name);
      const nextOptions = pluginOptions ?? existing?.options ?? {};
      const nextSpec = spec ?? existing?.spec;
      const prevReloads = existing?.reloads ?? 0;

      // Import & validate the new module BEFORE stopping the running one so syntax/version errors
      // leave the currently running plugin intact.
      const nextPlugin = await loader();
      if (nextPlugin.name !== name) {
        throw new Error(`Reloaded module exports plugin "${nextPlugin.name}", expected "${name}"`);
      }
      if (existing) await stopOneUnlocked(name);
      await startUnlocked(nextPlugin, nextOptions, { spec: nextSpec, reloads: prevReloads + 1 });
      return list().find((p) => p.name === name)!;
    });
  }

  async function stop(): Promise<void> {
    controller.abort();
    for (const { name, handle, abort, dispose } of started.splice(0).reverse()) {
      abort.abort();
      try {
        await handle.stop?.();
      } catch (error) {
        log(`plugin ${name} failed to stop: ${error instanceof Error ? error.message : String(error)}`);
      }
      // A safety net: what the plugin's own stop forgot to remove.
      dispose();
    }
  }

  function list(): RunningPluginInfo[] {
    return started.map((s) => ({
      name: s.name,
      ...(s.spec ? { spec: s.spec } : {}),
      ...(s.version ? { version: s.version } : {}),
      ...(s.description ? { description: s.description } : {}),
      apiVersion: s.apiVersion,
      startedAt: s.startedAt,
      reloads: s.reloads,
      options: s.options,
    }));
  }

  return {
    rpc,
    hasRpc: (name: string) => handlers.has(name),
    start,
    stopOne,
    reloadOne,
    stop,
    list,
    has: (name: string) => started.some((s) => s.name === name),
    names: () => started.map((s) => s.name),
  };
}

export type PluginRuntime = ReturnType<typeof createPluginRuntime>;

let importSeq = 0;
const requireCache = createRequire(import.meta.url).cache;

function realpathOrSelf(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * Loads a plugin module from a file path (relative to `baseDir` or absolute), a `file:` URL, or a
 * package name. Pass `bustCache: true` to force a fresh load of the entry for hot reload.
 */
export async function importPlugin(
  spec: string,
  baseDir: string,
  options?: { bustCache?: boolean },
): Promise<PimonPlugin> {
  const resolved = resolvePluginFile(spec, baseDir);
  let url = resolved.kind === "file" ? pathToFileURL(resolved.target).href : resolved.target;
  if (options?.bustCache && (resolved.kind === "file" || resolved.kind === "url")) {
    importSeq += 1;
    const bust = `${Date.now()}_${importSeq}`;
    const filePath = resolved.kind === "file" ? resolved.target : fileURLToPath(resolved.target);
    if (process.versions.bun) {
      // Bun ignores the query of a file: URL (it returns the first module) but keys a plain path's query.
      url = `${filePath}?v=${bust}`;
    } else {
      // The query busts only ESM: a CommonJS entry (.cjs, or .ts outside "type": "module" under tsx)
      // comes back from require.cache, keyed by the real path.
      for (const key of [filePath, realpathOrSelf(filePath)]) delete requireCache[key];
      url = `${url}${url.includes("?") ? "&" : "?"}v=${bust}`;
    }
  }
  const module = (await import(url)) as { default?: unknown; plugin?: unknown };
  return checkPlugin(module.default ?? module.plugin, `plugin ${spec}`);
}

/**
 * Loads and starts every enabled plugin of a `settings.json` `plugins` list, in order. On the first
 * failure the plugins already started are stopped, then it throws.
 */
export async function loadPlugins(list: unknown, runtime: PluginRuntime, baseDir: string): Promise<string[]> {
  try {
    const entries = PluginList.parse(list);
    for (const entry of entries) {
      const { module, options, enabled } =
        typeof entry === "string" ? { module: entry, options: {}, enabled: true } : entry;
      if (!enabled) continue;
      try {
        await runtime.start(await importPlugin(module, baseDir), options, { spec: module });
      } catch (error) {
        throw new Error(`plugin ${module} failed to start: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
    }
  } catch (error) {
    await runtime.stop();
    throw error;
  }
  return runtime.names();
}

// ---------------------------------------------------------------- PluginManager (daemon settings + live reload)

function normalizeEntry(entry: PluginEntry): NormalizedPluginEntry {
  if (typeof entry === "string") return { module: entry, options: {}, enabled: true };
  return { module: entry.module, options: entry.options ?? {}, enabled: entry.enabled ?? true };
}

function readSettingsFile(settingsFile: string): Record<string, unknown> {
  if (!existsSync(settingsFile)) return {};
  return JSON.parse(stripBom(readFileSync(settingsFile, "utf8"))) as Record<string, unknown>;
}

function writeSettingsFile(settingsFile: string, settings: Record<string, unknown>): void {
  writeAtomicJson(settingsFile, settings, { fsync: true });
}

export interface PluginManagerOptions {
  home: string;
  runtime: PluginRuntime;
  /** Set when `PIMON_PLUGINS` env var overrides `settings.json`. */
  envOverride?: PluginEntry[];
  baseDir: string;
}

/**
 * Manages persisted `settings.json` `plugins` entries alongside the live `PluginRuntime`,
 * supporting dynamic add/remove/enable/disable/reload without restarting the daemon.
 */
export class PluginManager {
  private readonly settingsFile: string;
  private entries: Array<NormalizedPluginEntry & { resolvedName?: string; error?: string }> = [];
  private readonly source: "settings" | "env";
  private readonly options: PluginManagerOptions;

  constructor(options: PluginManagerOptions) {
    this.options = options;
    this.settingsFile = path.join(options.home, "settings.json");
    this.source = options.envOverride ? "env" : "settings";
    const rawList = options.envOverride ?? readSettingsFile(this.settingsFile).plugins ?? [];
    this.entries = PluginList.parse(rawList).map(normalizeEntry);
  }

  /** Loads all enabled configured plugins at daemon startup. */
  async loadInitial(): Promise<string[]> {
    try {
      for (const entry of this.entries) {
        if (!entry.enabled) continue;
        try {
          const plugin = await importPlugin(entry.module, this.options.baseDir);
          entry.resolvedName = plugin.name;
          await this.options.runtime.start(plugin, entry.options, { spec: entry.module });
        } catch (error) {
          entry.error = error instanceof Error ? error.message : String(error);
          throw new Error(`plugin ${entry.module} failed to start: ${entry.error}`, { cause: error });
        }
      }
    } catch (error) {
      await this.options.runtime.stop();
      throw error;
    }
    return this.options.runtime.names();
  }

  private persist(): void {
    if (this.source === "env") return;
    const current = readSettingsFile(this.settingsFile);
    current.plugins = this.entries.map((e) =>
      e.enabled && Object.keys(e.options).length === 0
        ? e.module
        : { module: e.module, ...(Object.keys(e.options).length > 0 ? { options: e.options } : {}), enabled: e.enabled },
    );
    writeSettingsFile(this.settingsFile, current);
  }

  private guessName(spec: string): string {
    if (NAME.test(spec)) return spec;
    const base = path.basename(spec).replace(/\.(?:m|c)?[jt]s$/, "");
    if (base === "plugin") return path.basename(path.dirname(spec));
    return base;
  }

  has(nameOrSpec: string): boolean {
    return this.findIndex(nameOrSpec) >= 0;
  }

  private findIndex(nameOrSpec: string): number {
    return this.entries.findIndex(
      (e) => e.resolvedName === nameOrSpec || e.module === nameOrSpec || this.guessName(e.module) === nameOrSpec,
    );
  }

  list(): ManagedPluginStatus[] {
    const running = new Map(this.options.runtime.list().map((r) => [r.name, r]));
    const seen = new Set<string>();
    const out: ManagedPluginStatus[] = [];

    for (const entry of this.entries) {
      const name = entry.resolvedName ?? this.guessName(entry.module);
      const live = running.get(name);
      seen.add(name);
      out.push({
        name,
        spec: entry.module,
        enabled: entry.enabled,
        loaded: Boolean(live),
        source: this.source,
        ...(live?.version ? { version: live.version } : {}),
        ...(live?.description ? { description: live.description } : {}),
        ...(live?.apiVersion ? { apiVersion: live.apiVersion } : {}),
        ...(live?.startedAt ? { startedAt: live.startedAt } : {}),
        reloads: live?.reloads ?? 0,
        ...(entry.error ? { error: entry.error } : {}),
        options: entry.options,
      });
    }
    for (const live of running.values()) {
      if (seen.has(live.name)) continue;
      out.push({
        name: live.name,
        spec: live.spec ?? live.name,
        enabled: true,
        loaded: true,
        source: this.source,
        ...(live.version ? { version: live.version } : {}),
        ...(live.description ? { description: live.description } : {}),
        apiVersion: live.apiVersion,
        startedAt: live.startedAt,
        reloads: live.reloads,
        options: live.options,
      });
    }
    return out;
  }

  async add(input: { module: string; options?: Record<string, unknown>; enabled?: boolean }): Promise<ManagedPluginStatus> {
    const enabled = input.enabled ?? true;
    const opts = input.options ?? {};
    const plugin = await importPlugin(input.module, this.options.baseDir, { bustCache: true });
    if (this.entries.some((e) => e.resolvedName === plugin.name || e.module === input.module)) {
      throw new Error(`Plugin "${plugin.name}" is already configured`);
    }
    if (enabled) {
      await this.options.runtime.start(plugin, opts, { spec: input.module });
    }
    this.entries.push({ module: input.module, options: opts, enabled, resolvedName: plugin.name });
    this.persist();
    return this.list().find((p) => p.name === plugin.name)!;
  }

  async remove(name: string): Promise<boolean> {
    const idx = this.findIndex(name);
    if (idx < 0) {
      const stopped = await this.options.runtime.stopOne(name);
      return stopped;
    }
    const [entry] = this.entries.splice(idx, 1);
    const targetName = entry!.resolvedName ?? name;
    await this.options.runtime.stopOne(targetName);
    this.persist();
    return true;
  }

  async enable(name: string): Promise<ManagedPluginStatus> {
    const idx = this.findIndex(name);
    if (idx < 0) throw new Error(`Unknown plugin "${name}"`);
    const entry = this.entries[idx]!;
    const wasEnabled = entry.enabled;
    entry.enabled = true;
    entry.error = undefined;
    const targetName = entry.resolvedName ?? this.guessName(entry.module);
    if (!this.options.runtime.has(targetName)) {
      try {
        const plugin = await importPlugin(entry.module, this.options.baseDir, { bustCache: true });
        entry.resolvedName = plugin.name;
        await this.options.runtime.start(plugin, entry.options, { spec: entry.module });
      } catch (error) {
        // Not running: the entry says what it was before, and why the enable failed.
        entry.enabled = wasEnabled;
        entry.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    this.persist();
    return this.list().find((p) => p.name === (entry.resolvedName ?? targetName))!;
  }

  async disable(name: string): Promise<ManagedPluginStatus> {
    const idx = this.findIndex(name);
    if (idx < 0) throw new Error(`Unknown plugin "${name}"`);
    const entry = this.entries[idx]!;
    entry.enabled = false;
    const targetName = entry.resolvedName ?? this.guessName(entry.module);
    await this.options.runtime.stopOne(targetName);
    this.persist();
    return this.list().find((p) => p.name === targetName)!;
  }

  async reload(name: string): Promise<ManagedPluginStatus> {
    const idx = this.findIndex(name);
    if (idx < 0) throw new Error(`Unknown plugin "${name}"`);
    const entry = this.entries[idx]!;
    if (!entry.enabled) throw new Error(`Plugin "${name}" is disabled; enable it first`);
    const targetName = entry.resolvedName ?? this.guessName(entry.module);
    entry.error = undefined;
    try {
      await this.options.runtime.reloadOne(
        targetName,
        () => importPlugin(entry.module, this.options.baseDir, { bustCache: true }),
        entry.options,
        entry.module,
      );
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
    return this.list().find((p) => p.name === targetName)!;
  }
}
