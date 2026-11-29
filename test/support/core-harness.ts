// The Core daemon in memory, started as the daemon starts it (event layer, then plugins through the
// plugin runtime, then recovery), with scripted models instead of LLMs. Each agent's model id picks
// its "brain": a function from the transcript so far to the next assistant message.
// Core-only: imports nothing from plugins/.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createPluginRuntime, loadPlugins } from "../../daemon/plugin-loader.ts";
import { createEventLayer } from "../../events/index.ts";
import type { RouteRegistrar, RouteRequest, RouteResponse } from "../../events/sources.ts";
import { createAgentApi, PiAgentHost } from "../../host/pi-agent-host.ts";
import { type Brain, registerScripted, type View } from "../../host/scripted-models.ts";
import type { PimonPlugin } from "../../sdk/plugin.ts";

export { type Brain, call, say, type View } from "../../host/scripted-models.ts";

export interface HarnessOptions {
  brains: Record<string, Brain>;
  /** Native providers to add to the shared ModelRuntime; models refreshed. */
  providers?: Array<{ id: string; create: () => unknown }>;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high";
  /** Reuse a home from an earlier harness (a restart). */
  root?: string;
  /** The event layer's clock (scheduler, event log). */
  now?: () => number;
  /** Extra host options (idleCloseMs, onInterrupted, settingsFor...). */
  hostOptions?: Partial<ConstructorParameters<typeof PiAgentHost>[0]>;
  /** Plugin objects started before `plugins` (e.g. test fixtures), with their options. */
  start?: Array<{ plugin: PimonPlugin; options?: Record<string, unknown> }>;
  /** A settings.json `plugins` list to load; paths relative to `pluginBaseDir`. */
  plugins?: unknown[];
  pluginBaseDir?: string;
  /** Wraps hook registration, e.g. to stall a plugin's handler and simulate a crash mid-delivery. */
  wrapHooks?: (name: string, handler: (...args: any[]) => unknown) => (...args: any[]) => unknown;
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export async function createHarness(options: HarnessOptions) {
  const root = options.root ?? mkdtempSync(path.join(os.tmpdir(), "pimon-test-"));
  const repo = path.join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const seen: Array<{ model: string; view: View }> = [];
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(root, "auth.json"),
    modelsPath: path.join(root, "models.json"),
    refreshOnCreate: false,
  });
  const faux = await registerScripted(modelRuntime, options.brains, seen);
  for (const provider of options.providers ?? []) {
    modelRuntime.registerNativeProvider(provider.create() as never);
    await modelRuntime.refresh({ providers: [provider.id], allowNetwork: true } as never);
  }
  const host = new PiAgentHost({
    dataDir: path.join(root, "host"),
    modelRuntime,
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
    ...(options.hostOptions ?? {}),
    resolveModel: (providerModel) => {
      const [providerId, ...rest] = providerModel.split("/");
      if (providerId !== "faux") {
        const native = modelRuntime.getModel(providerId!, rest.join("/"));
        if (!native) throw new Error(`Unknown model ${providerModel}`);
        return native as never;
      }
      const id = providerModel.split("/").at(-1)!;
      const model = faux.getModel(id);
      if (!model) throw new Error(`Unknown model ${providerModel}`);
      return model;
    },
  });
  if (options.wrapHooks) {
    const original = host.addHook.bind(host);
    host.addHook = (name: string, handler: any) => original(name, options.wrapHooks!(name, handler) as never);
  }
  const agents = createAgentApi(host);
  // The daemon's HTTP routes, in memory: `routes.get("GET /plugins/x/y")!(request)`.
  const routes = new Map<string, (request: RouteRequest) => Promise<RouteResponse> | RouteResponse>();
  const http: RouteRegistrar = {
    route(method, pathname, handler) {
      const key = `${method.toUpperCase()} ${pathname}`;
      if (routes.has(key)) throw new Error(`route ${key} is taken`);
      routes.set(key, handler);
      return () => routes.delete(key);
    },
  };
  const events = await createEventLayer({
    agents,
    hooks: { on: (name, handler) => host.addHook(name, handler as never) },
    dataDir: path.join(root, "home", "events"),
    http,
    schedulerIntervalMs: 0,
    ...(options.now ? { now: options.now } : {}),
  });
  const plugins = createPluginRuntime({ host, events, http, pluginsDir: path.join(root, "home", "plugins") });
  for (const { plugin, options: pluginOptions } of options.start ?? []) await plugins.start(plugin, pluginOptions ?? {});
  if (options.plugins) await loadPlugins(options.plugins, plugins, options.pluginBaseDir ?? root);
  await events.startSources();
  // As the daemon does once its plugins are up.
  const recovered = await host.recover();
  return {
    root,
    repo,
    host,
    agents,
    pluginRuntime: plugins,
    routes,
    /** Calls a plugin RPC, as `POST /rpc/<name>` does. */
    rpc: (name: string, input?: unknown) => plugins.rpc.call(name, input),
    modelRuntime,
    events,
    recovered,
    seen,
    /** Model calls made by one brain. */
    viewsOf: (model: string) => seen.filter((entry) => entry.model === model).map((e) => e.view),
    async stop() {
      await plugins.stop();
      events.stop();
      await host.shutdown();
      faux.unregister();
    },
    cleanup() {
      // Windows can hold a just-closed file (session JSONL, sockets) for a moment.
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
