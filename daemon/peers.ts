// Daemon-to-daemon federation: manages remote pimon peers, proxies agent/model/RPC calls,
// aggregates federation views, and optionally bridges remote EventBus topics into the local bus
// under `peer/<name>/<topic>` (with loop prevention and Last-Event-ID reconnection).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { EventLayer } from "../events/index.ts";
import type { PiAgentHost } from "../host/pi-agent-host.ts";
import {
  PimonClient,
  type AddPeerInput,
  type FederatedAgent,
  type FederatedModel,
  type FederationAgentsResult,
  type FederationModelsResult,
} from "../sdk/client.ts";
import type {
  AgentEvent,
  BusEvent,
  JsonValue,
  ModelInfo,
  PeerAgentProxy,
  PeerApi,
  PeerInfo,
  PermissionResponse,
  RemoteCreateAgentInput,
  SendOptions,
  UpdateAgentInput,
} from "../sdk/plugin.ts";

const PEER_NAME = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

const PeerEntrySchema = z.object({
  name: z.string().regex(PEER_NAME, "peer name must match [a-z0-9][a-z0-9._-]*"),
  url: z
    .string()
    .url("peer url must be a valid http(s) URL")
    // Zod 4 runs refinements even after `.url()` failed: never let `new URL` throw here.
    .refine((url) => URL.canParse(url) && /^https?:$/.test(new URL(url).protocol), "peer url must use http: or https:"),
  token: z.string().min(1).optional(),
  tokenEnv: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  bridgeEvents: z.array(z.string().min(1)).optional(),
});

const PeersFileSchema = z.object({
  peers: z.array(PeerEntrySchema).default([]),
});

export type StoredPeer = z.infer<typeof PeerEntrySchema>;

interface PeerRuntimeState {
  config: StoredPeer;
  status: "online" | "offline" | "unknown";
  nodeId?: string;
  nodeName?: string;
  sdkVersion?: string;
  latencyMs?: number;
  lastCheckedAt?: string;
  error?: string;
  bridgeAbort?: AbortController;
}

export interface PeerManagerOptions {
  home: string;
  localNodeId: string;
  host: PiAgentHost;
  events: EventLayer;
  /** Optional initial peers from `settings.json` (`peers`), merged if not already in `peers.json`. */
  initialPeers?: unknown;
  log?: (line: string) => void;
  /** Default HTTP timeout for peer calls (ms). */
  timeoutMs?: number;
}

function atomicWriteJson(file: string, value: unknown, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  renameSync(tmp, file);
}

function resolvePeerToken(peer: StoredPeer): string {
  if (peer.tokenEnv) {
    const val = process.env[peer.tokenEnv]?.trim();
    if (!val) throw new Error(`Peer "${peer.name}": environment variable ${peer.tokenEnv} is not set`);
    return val;
  }
  if (peer.token) return peer.token;
  throw new Error(`Peer "${peer.name}" has neither token nor tokenEnv configured`);
}

function toPeerInfo(state: PeerRuntimeState): PeerInfo {
  return {
    name: state.config.name,
    url: state.config.url,
    enabled: state.config.enabled,
    status: state.status,
    ...(state.nodeId ? { nodeId: state.nodeId } : {}),
    ...(state.nodeName ? { nodeName: state.nodeName } : {}),
    ...(state.sdkVersion ? { sdkVersion: state.sdkVersion } : {}),
    ...(state.latencyMs !== undefined ? { latencyMs: state.latencyMs } : {}),
    ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
    ...(state.error ? { error: state.error } : {}),
    ...(state.config.bridgeEvents?.length ? { bridgeEvents: [...state.config.bridgeEvents] } : {}),
  };
}

export class PeerManager {
  private readonly peersFile: string;
  private readonly states = new Map<string, PeerRuntimeState>();
  private readonly log: (line: string) => void;
  private readonly timeoutMs: number;
  private stopped = false;
  private readonly options: PeerManagerOptions;

  constructor(options: PeerManagerOptions) {
    this.options = options;
    this.peersFile = path.join(options.home, "peers.json");
    this.log = options.log ?? (() => {});
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.load();
  }

  private load(): void {
    const loaded: StoredPeer[] = [];
    if (existsSync(this.peersFile)) {
      const parsed = PeersFileSchema.parse(JSON.parse(readFileSync(this.peersFile, "utf8")));
      loaded.push(...parsed.peers);
    }
    if (Array.isArray(this.options.initialPeers)) {
      for (const raw of this.options.initialPeers) {
        const parsed = PeerEntrySchema.parse(raw);
        if (!loaded.some((p) => p.name === parsed.name)) loaded.push(parsed);
      }
    }
    for (const config of loaded) {
      this.warnIfPlainRemote(config);
      this.states.set(config.name, { config, status: "unknown" });
    }
  }

  /** The bearer token crosses the network in clear over `http:` to anything but this machine. */
  private warnIfPlainRemote(config: StoredPeer): void {
    const url = new URL(config.url);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol === "http:" && !["127.0.0.1", "::1", "localhost"].includes(host)) {
      this.log(`warning: peer ${config.name} uses plain http to ${url.host}: its token travels unencrypted; use https, a VPN or an SSH tunnel`);
    }
  }

  private save(): void {
    const peers = [...this.states.values()].map((s) => s.config);
    atomicWriteJson(this.peersFile, { peers }, 0o600);
  }

  /** Starts background event bridges for enabled peers that configure `bridgeEvents`. */
  start(): void {
    this.stopped = false;
    for (const state of this.states.values()) {
      if (state.config.enabled && state.config.bridgeEvents?.length) {
        this.startBridge(state);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.states.values()) {
      state.bridgeAbort?.abort();
      state.bridgeAbort = undefined;
    }
  }

  private startBridge(state: PeerRuntimeState): void {
    state.bridgeAbort?.abort();
    const patterns = state.config.bridgeEvents ?? [];
    if (!state.config.enabled || patterns.length === 0 || this.stopped) return;
    const controller = new AbortController();
    state.bridgeAbort = controller;

    for (const topic of patterns) {
      void this.runBridgeLoop(state, topic, controller.signal);
    }
  }

  private async runBridgeLoop(state: PeerRuntimeState, topic: string, signal: AbortSignal): Promise<void> {
    let lastEventId: string | undefined;
    let backoffMs = 500;
    while (!signal.aborted && !this.stopped) {
      try {
        const client = this.client(state.config.name);
        for await (const frame of client.events.stream({ topic, lastEventId, signal })) {
          backoffMs = 500;
          if (frame.type === "gap") {
            this.log(`peer ${state.config.name} event bridge gap (${topic}): ${frame.reason}`);
            continue;
          }
          const remote = frame.event;
          if (frame.id) lastEventId = frame.id;
          // Loop prevention: never re-bridge events that already originated from another peer.
          if (remote.topic.startsWith("peer/")) continue;
          this.options.events.bus.publish({
            topic: `peer/${state.config.name}/${remote.topic}`,
            source: `peer:${state.config.name}`,
            trust: "external",
            payload: {
              peer: state.config.name,
              remoteEventId: remote.id,
              remoteTopic: remote.topic,
              remoteTrust: remote.trust,
              remoteTimestamp: remote.timestamp,
              payload: remote.payload,
            },
          });
        }
      } catch (error) {
        if (signal.aborted || this.stopped) break;
        const msg = error instanceof Error ? error.message : String(error);
        state.status = "offline";
        state.error = msg;
        this.log(`peer ${state.config.name} bridge (${topic}) disconnected: ${msg}`);
      }
      if (signal.aborted || this.stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, backoffMs);
        timer.unref?.();
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      backoffMs = Math.min(backoffMs * 2, 15_000);
    }
  }

  list(): PeerInfo[] {
    return [...this.states.values()].map(toPeerInfo);
  }

  get(name: string): PeerInfo | null {
    const state = this.states.get(name);
    return state ? toPeerInfo(state) : null;
  }

  add(input: AddPeerInput): PeerInfo {
    // A ZodError: the daemon answers 400.
    const parsed = PeerEntrySchema.refine((p) => p.token || p.tokenEnv, "Peer requires either `token` or `tokenEnv`").parse(input);
    this.warnIfPlainRemote(parsed);
    const existing = this.states.get(parsed.name);
    existing?.bridgeAbort?.abort();
    const state: PeerRuntimeState = { config: parsed, status: "unknown" };
    this.states.set(parsed.name, state);
    this.save();
    if (!this.stopped && parsed.enabled && parsed.bridgeEvents?.length) {
      this.startBridge(state);
    }
    return toPeerInfo(state);
  }

  remove(name: string): boolean {
    const state = this.states.get(name);
    if (!state) return false;
    state.bridgeAbort?.abort();
    this.states.delete(name);
    this.save();
    return true;
  }

  client(name: string): PimonClient {
    const state = this.states.get(name);
    if (!state) throw new Error(`Unknown peer "${name}"`);
    if (!state.config.enabled) throw new Error(`Peer "${name}" is disabled`);
    return new PimonClient({
      baseUrl: state.config.url,
      token: resolvePeerToken(state.config),
      timeoutMs: this.timeoutMs,
    });
  }

  async ping(name: string): Promise<PeerInfo> {
    const state = this.states.get(name);
    if (!state) throw new Error(`Unknown peer "${name}"`);
    const started = Date.now();
    try {
      const client = this.client(name);
      const [health, node] = await Promise.all([
        client.health({ timeoutMs: 5_000 }),
        client.node({ timeoutMs: 5_000 }).catch(() => null),
      ]);
      const latencyMs = Date.now() - started;
      if (node && node.id === this.options.localNodeId) {
        state.status = "offline";
        state.error = "Peer points to this same daemon node";
      } else {
        state.status = "online";
        state.error = undefined;
      }
      state.latencyMs = latencyMs;
      state.lastCheckedAt = new Date().toISOString();
      if (node) {
        state.nodeId = node.id;
        state.nodeName = node.name;
        state.sdkVersion = node.sdkVersion;
      } else if (health) {
        state.nodeName = state.nodeName ?? name;
      }
    } catch (error) {
      state.status = "offline";
      state.latencyMs = Date.now() - started;
      state.lastCheckedAt = new Date().toISOString();
      state.error = error instanceof Error ? error.message : String(error);
    }
    return toPeerInfo(state);
  }

  async pingAll(): Promise<PeerInfo[]> {
    const names = [...this.states.keys()].filter((name) => this.states.get(name)?.config.enabled);
    await Promise.all(names.map((name) => this.ping(name)));
    return this.list();
  }

  agentProxy(name: string): PeerAgentProxy {
    const getClient = () => this.client(name);
    return {
      list: (options) => getClient().agents.list(options),
      get: (id) => getClient().agents.get(id),
      create: (input: RemoteCreateAgentInput) => getClient().agents.create(input),
      update: (id: string, patch: UpdateAgentInput) => getClient().agents.update(id, patch),
      send: (id: string, text: string, options?: SendOptions) => getClient().agents.send(id, text, options),
      archive: (id: string) => getClient().agents.archive(id),
      unarchive: (id: string) => getClient().agents.unarchive(id),
      delete: (id: string) => getClient().agents.delete(id),
      abort: (id: string) => getClient().agents.abort(id),
      answerPermission: (id: string, requestId: string, response: PermissionResponse) =>
        getClient().agents.answerPermission(id, requestId, response),
      subscribe: (listener: (event: AgentEvent) => void, options?: { agentId?: string }) => {
        const controller = new AbortController();
        void (async () => {
          try {
            const client = getClient();
            for await (const event of client.agents.stream({ agentId: options?.agentId, signal: controller.signal })) {
              if (controller.signal.aborted) break;
              listener(event);
            }
          } catch (error) {
            // An abort is the subscriber leaving; anything else ends the subscription and is logged.
            if (!controller.signal.aborted) this.log(`peer ${name} agent subscription ended: ${error instanceof Error ? error.message : String(error)}`);
          }
        })();
        return () => controller.abort();
      },
    };
  }

  /** Aggregates local agents + agents from all enabled peers. */
  async federationAgents(options?: { includeArchived?: boolean }): Promise<FederationAgentsResult> {
    const all = Boolean(options?.includeArchived);
    const agents: FederatedAgent[] = this.options.host.list({ includeArchived: all }).map((agent) => ({ peer: "local", agent }));
    const errors: Record<string, string> = {};

    const enabled = [...this.states.values()].filter((s) => s.config.enabled);
    await Promise.all(
      enabled.map(async (state) => {
        try {
          const remote = await this.client(state.config.name).agents.list({ includeArchived: all });
          state.status = "online";
          state.error = undefined;
          for (const agent of remote) agents.push({ peer: state.config.name, agent });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          state.status = "offline";
          state.error = msg;
          errors[state.config.name] = msg;
        }
      }),
    );
    return { agents, errors };
  }

  /** Aggregates local models + models from all enabled peers. */
  async federationModels(provider?: string): Promise<FederationModelsResult> {
    const models: FederatedModel[] = this.options.host.modelRuntime.getModels(provider).map((m) => ({
      peer: "local",
      model: {
        provider: m.provider,
        id: m.id,
        ref: `${m.provider}/${m.id}`,
        name: m.name ?? m.id,
        reasoning: Boolean(m.reasoning),
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
        thinkingLevels: getSupportedThinkingLevels(m),
      },
    }));
    const errors: Record<string, string> = {};

    const enabled = [...this.states.values()].filter((s) => s.config.enabled);
    await Promise.all(
      enabled.map(async (state) => {
        try {
          const remote = await this.client(state.config.name).models(provider);
          state.status = "online";
          state.error = undefined;
          for (const model of remote) models.push({ peer: state.config.name, model });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          state.status = "offline";
          state.error = msg;
          errors[state.config.name] = msg;
        }
      }),
    );
    return { models, errors };
  }

  /** Public `PeerApi` handed to plugins via `ctx.peers`. */
  readonly api: PeerApi = {
    list: () => this.list(),
    get: (name) => this.get(name),
    ping: (name) => this.ping(name),
    models: (name, provider): Promise<ModelInfo[]> => this.client(name).models(provider),
    agents: (name) => this.agentProxy(name),
    rpc: (name, method, input) => this.client(name).rpc(method, input),
    publish: (name, topic, payload: JsonValue = null): Promise<BusEvent> => this.client(name).events.publish(topic, payload),
  };
}

/** Empty fallback PeerApi used in standalone tests when no PeerManager is attached. */
export const NOOP_PEER_API: PeerApi = {
  list: () => [],
  get: () => null,
  ping: async (name) => {
    throw new Error(`Unknown peer "${name}"`);
  },
  models: async (name) => {
    throw new Error(`Unknown peer "${name}"`);
  },
  agents: (name) => {
    throw new Error(`Unknown peer "${name}"`);
  },
  rpc: async (name) => {
    throw new Error(`Unknown peer "${name}"`);
  },
  publish: async (name) => {
    throw new Error(`Unknown peer "${name}"`);
  },
};
