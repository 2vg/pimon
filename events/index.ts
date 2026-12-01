// The daemon's event layer, shared by every plugin: the bus, rules, timers and agent lifecycle
// events, per-agent schedules with `at` and catch-up, outside sources (webhook first), and a
// persistent event log. It knows no plugin: plugins reserve their topics and pick which agents get
// the bus tools (`EventApi`).
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { AgentApi, EventApi, HookApi, OpenRequest } from "../sdk/plugin.ts";
import { EventBus } from "./bus.ts";
import { CORE_RESERVED_TOPICS, createBusTools } from "./bus-tools.ts";
import { EventLog } from "./event-log.ts";
import { HostAdapter } from "./host-adapter.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";
import { RuleFiles } from "./rule-files.ts";
import { RuleEngine } from "./rules.ts";
import { createScheduleTools } from "./schedule-tools.ts";
import { Scheduler } from "./scheduler.ts";
export type { ScheduleInput } from "./scheduler.ts";
export type { AgentEventBase, CoreEventMap, CoreTopic, RuleReportBase } from "./catalog.ts";
import { type RouteRegistrar, SourceHost } from "./sources.ts";
import { TimerSource } from "./timers.ts";

export interface EventLayerOptions {
  /** `unarchive` serves `agent.send` rules with `unarchive: true`. */
  agents: Pick<AgentApi, "get" | "send"> & Partial<Pick<AgentApi, "unarchive">>;
  hooks: HookApi;
  dataDir: string;
  /** The daemon's HTTP API, for webhook-style sources; without it such sources cannot start. */
  http?: RouteRegistrar;
  retentionDays?: number;
  log?: (line: string) => void;
  /** Scheduler check interval; 0 leaves the clock to the caller (tests call `scheduler.tick()`). */
  schedulerIntervalMs?: number;
  /** For tests: the scheduler's and event log's clock. */
  now?: () => number;
}

const NO_HTTP: RouteRegistrar = {
  route() {
    throw new Error("this daemon has no HTTP API for sources");
  },
};

export async function createEventLayer(options: EventLayerOptions) {
  const { dataDir } = options;
  const log = options.log ?? (() => {});
  mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, "state.json");
  const bus = new EventBus(
    {
      load: () => (readJsonFile(stateFile) as Record<string, never> | undefined) ?? {},
      save: (state) => writeJsonFile(stateFile, state),
    },
    options.now,
  );
  const eventLog = new EventLog(path.join(dataDir, "log"), bus, options.retentionDays ?? 30, options.now);

  // Lifecycle hooks become `agent/...` events.
  const adapter = new HostAdapter(bus, options.agents);
  const removeAdapterHooks = adapter.register(options.hooks);

  // Rules and timers from the person's files.
  const files = new RuleFiles(dataDir);
  files.ensure();
  const engine = new RuleEngine(bus, adapter);
  const timers = new TimerSource(bus);
  function reloadRules(): void {
    try {
      const rules = files.loadAll();
      const timerList = files.loadTimers();
      engine.load(rules);
      timers.load(timerList);
      bus.publish({ topic: "bus/rules/loaded", source: "bus", payload: { rules: rules.length, timers: timerList.length } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bus.publish({ topic: "bus/rules/invalid", source: "bus", payload: { message } });
    }
  }
  reloadRules();

  // Schedules wake their owner the way a rule does, so the chain/hop guard applies to them too.
  const scheduler = new Scheduler(path.join(dataDir, "schedules.json"), bus, ({ agentId, text, ruleId, cause }) =>
    adapter.sendToAgent({ agentId, text, ruleId, cause, behavior: "steer", unarchive: false }),
    options.now,
  );
  if (options.schedulerIntervalMs !== 0) scheduler.start(options.schedulerIntervalMs);

  // An archived or deleted agent's rules and schedules would only fail from now on.
  const removeOwnerCleanup = bus.subscribe("agent/+", (event) => {
    if (event.source !== "host" || (event.topic !== "agent/archived" && event.topic !== "agent/deleted")) return;
    const agentId = (event.payload as { agentId?: unknown } | null)?.agentId;
    if (typeof agentId !== "string") return;
    try {
      if (files.removeAgentRulesOf(agentId) > 0) reloadRules();
    } catch (error) {
      log(`events: failed to remove rules for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      scheduler.removeOwnedBy(agentId);
    } catch (error) {
      log(`events: failed to remove schedules for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  const sources = new SourceHost(bus, options.http ?? NO_HTTP, dataDir, log);

  // Plugins reserve their topics and choose which agents get the bus and schedule tools.
  // Counted, so a prefix two plugins reserved stays reserved until both let go.
  const reserved = new Map<string, number>();
  function reserve(prefixes: string[]): () => void {
    const list = [...new Set(prefixes.map((p) => (p.endsWith("/") ? p : `${p}/`)))];
    for (const prefix of list) reserved.set(prefix, (reserved.get(prefix) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const prefix of list) {
        const left = (reserved.get(prefix) ?? 1) - 1;
        if (left > 0) reserved.set(prefix, left);
        else reserved.delete(prefix);
      }
    };
  }
  const grants = new Set<(request: OpenRequest) => boolean>();
  const reservedTopics = () => [...CORE_RESERVED_TOPICS, ...reserved.keys()];
  const agentTools = [
    ...createBusTools({ bus, files, adapter, reloadRules, reservedTopics }),
    ...createScheduleTools(scheduler),
  ];
  const removeToolHook = options.hooks.on("agent.open.before", async ({ request }) => {
    if (![...grants].some((grant) => grant(request))) return;
    return { ...request, tools: [...request.tools, ...agentTools] };
  });

  /** The SDK's view of this layer, as plugins get it. */
  const api: EventApi = {
    publish: (input) => bus.publish(input),
    subscribe: (pattern, listener) => bus.subscribe(pattern, listener),
    recent: (pattern, limit) => bus.recent(pattern, limit),
    state: { get: (key) => bus.getState(key), set: (key, value) => bus.setState(key, value) },
    ancestry: (agentId) => adapter.ancestry(agentId),
    reserveTopics: reserve,
    grantTools(predicate) {
      grants.add(predicate);
      return () => grants.delete(predicate);
    },
    rules: { list: () => files.loadAll(), reload: reloadRules },
    scheduler: {
      list: (owner) => scheduler.list(owner),
      add: (input) => scheduler.add(input),
      remove: (id, owner) => scheduler.remove(id, owner),
    },
    sources: {
      // A source type's topics are its own: reserve `<type>/` so agents cannot publish as it.
      registerType(type) {
        const remove = sources.registerType(type);
        const unreserve = reserve([`${type.type}/`]);
        return () => {
          remove();
          unreserve();
        };
      },
      start: (config) => sources.start(config),
    },
  };

  return {
    bus,
    adapter,
    files,
    scheduler,
    sources,
    eventLog,
    reloadRules,
    /** Topic prefixes agents may not publish: the core ones plus what plugins reserved. */
    reservedTopics,
    api,
    /** Starts the sources in `sources.json`; after plugins start, so their source types exist. */
    startSources: () => sources.loadFile(),
    stop() {
      removeToolHook();
      removeOwnerCleanup();
      for (const remove of removeAdapterHooks) remove();
      sources.stop();
      scheduler.stop();
      engine.dispose();
      timers.dispose();
      eventLog.close();
    },
  };
}

export type EventLayer = Awaited<ReturnType<typeof createEventLayer>>;
