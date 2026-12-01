// Typed HTTP + SSE remote client for the pimon daemon control API.
// Zero external dependencies — works in Node >= 24, Electron, and browsers alike.
import type {
  AgentEvent,
  AgentInfo,
  BusEvent,
  CreateAgentInput,
  DaemonNodeInfo,
  JsonValue,
  McpHttpServerSpec,
  McpServerSpec,
  McpStdioServerSpec,
  ModelInfo,
  PeerInfo,
  PermissionRequest,
  PermissionResponse,
  RemoteCreateAgentInput,
  Schedule,
  ScheduleInput,
  SendOptions,
  TimelineEntry,
  UpdateAgentInput,
} from "./plugin.ts";

export type {
  AgentEvent,
  AgentInfo,
  BusEvent,
  CreateAgentInput,
  DaemonNodeInfo,
  JsonValue,
  McpHttpServerSpec,
  McpServerSpec,
  McpStdioServerSpec,
  ModelInfo,
  PeerInfo,
  PermissionRequest,
  PermissionResponse,
  RemoteCreateAgentInput,
  Schedule,
  ScheduleInput,
  SendOptions,
  TimelineEntry,
  UpdateAgentInput,
};

/** `GET /agents/:id`: the agent plus its open-session state and latest turn. */
export type AgentDetails = AgentInfo & { session?: unknown; timeline?: TimelineEntry[] };

/** `GET /health`: process and agent counters. */
export interface DaemonHealth {
  pid: number;
  /** Seconds since the daemon started. */
  uptimeS: number;
  /** Agents on record (archived included). */
  agents: number;
  /** Agents not archived. */
  active: number;
  /** Agents with a running turn. */
  running: number;
  /** Turn slots taken (`maxRunningTurns`). */
  slotsInUse: number;
  /** Open Pi sessions. */
  liveSessions: number;
  /** Permission requests waiting for an answer. */
  pendingPermissions: number;
  /** Messages queued for agents. */
  outbox: number;
  rssMb: number;
  heapUsedMb: number;
  /** Uncaught errors since start. */
  uncaught: number;
}

/** `GET /node`: this daemon's identity, versions and plugins. */
export interface NodeDetails extends DaemonNodeInfo {
  /** `PLUGIN_SDK_VERSION` of the daemon. */
  sdkVersion: string;
  /** `PLUGIN_API_VERSION` of the daemon. */
  apiVersion: number;
  /** Names of the running plugins. */
  plugins: string[];
  peerCount: number;
}

/** A plugin as `pimon plugin list` shows it. */
export interface ManagedPluginStatus {
  name: string;
  /** The module spec from `settings.json` or `PIMON_PLUGINS`. */
  spec: string;
  enabled: boolean;
  /** Started and running. */
  loaded: boolean;
  /** Where the entry comes from: `settings.json` or the `PIMON_PLUGINS` environment variable. */
  source: "settings" | "env";
  version?: string;
  description?: string;
  apiVersion?: number;
  /** ISO time of the last start. */
  startedAt?: string;
  /** Live reloads since the daemon started. */
  reloads: number;
  /** Why the last start failed. */
  error?: string;
  options?: Record<string, unknown>;
}

/** What `peers.add` takes. Give the bearer token inline or name the environment variable holding it. */
export interface AddPeerInput {
  /** Local name of the peer (`peer/<name>/...` topics, `/peers/<name>` routes). */
  name: string;
  /** Base URL of the peer daemon's HTTP API. */
  url: string;
  /** The peer's bearer token. */
  token?: string;
  /** The environment variable holding the peer's token. */
  tokenEnv?: string;
  enabled?: boolean;
  /** Topic patterns to bridge in from the peer as `peer/<name>/<topic>`. */
  bridgeEvents?: string[];
}

/** An agent of one peer, from `peers.federationAgents`. */
export interface FederatedAgent {
  peer: string;
  agent: AgentInfo;
}

/** A model of one peer, from `peers.federationModels`. */
export interface FederatedModel {
  peer: string;
  model: ModelInfo;
}

/** Agents of every reachable peer; `errors` maps the unreachable ones to why. */
export interface FederationAgentsResult {
  agents: FederatedAgent[];
  errors: Record<string, string>;
}

/** Models of every reachable peer; `errors` maps the unreachable ones to why. */
export interface FederationModelsResult {
  models: FederatedModel[];
  errors: Record<string, string>;
}

/** A frame of `events.stream`: an event, or a `gap` when events were missed (resume id unknown or ring truncated). */
export type BusStreamFrame =
  | { type: "bus"; id?: string; event: BusEvent }
  | { type: "gap"; reason: "unknown-id" | "truncated" };

/** A peer's agents, as `client.peers.agents(name)` returns them. */
export type PeerAgentsClient = Omit<PimonClient["agents"], "timeline" | "messages">;

/** A non-2xx answer: `status` is the HTTP status, `body` the parsed reply. */
export class PimonClientError extends Error {
  // Plain fields, not parameter properties: Node's type stripping (erasable syntax) rejects those.
  readonly status: number;
  readonly body?: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "PimonClientError";
    this.status = status;
    this.body = body;
  }
}

/** What `new PimonClient` takes. */
export interface PimonClientOptions {
  /** Base URL of the daemon control API, e.g. `http://127.0.0.1:18720`. */
  baseUrl: string;
  /** Bearer token from `$PIMON_HOME/token`. */
  token: string;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
  /** Default request timeout in milliseconds for non-streaming calls (default 30_000). */
  timeoutMs?: number;
  /** Called with a stream frame whose `data` is not JSON; the frame is skipped (default: skipped silently). */
  onParseError?: (frame: SseFrame, error: unknown) => void;
}

/** One server-sent event. */
export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/** Parses an HTTP `text/event-stream` response body into individual SSE frames. */
export async function* parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let id: string | undefined;
  let event: string | undefined;
  let dataLines: string[] = [];
  let doneReading = false;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) {
        doneReading = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let offset = 0;
      let nl = buffer.indexOf("\n", offset);
      while (nl >= 0) {
        let line = buffer.slice(offset, nl);
        offset = nl + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);

        if (line === "") {
          if (dataLines.length > 0) {
            yield { ...(id !== undefined ? { id } : {}), ...(event !== undefined ? { event } : {}), data: dataLines.join("\n") };
          }
          id = undefined;
          event = undefined;
          dataLines = [];
        } else if (line.startsWith(":")) {
          // Comment / keepalive line.
        } else {
          const colon = line.indexOf(":");
          const field = colon >= 0 ? line.slice(0, colon) : line;
          let val = colon >= 0 ? line.slice(colon + 1) : "";
          if (val.startsWith(" ")) val = val.slice(1);
          if (field === "data") dataLines.push(val);
          else if (field === "event") event = val;
          else if (field === "id") id = val;
        }
        nl = buffer.indexOf("\n", offset);
      }
      if (offset > 0) buffer = buffer.slice(offset);
    }
    // A frame without its terminating blank line was cut off mid-write: dropped, never half-parsed.
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Cancel the underlying stream when the consumer exits early (`break` / `return` / pre-aborted signal)
    // so HTTP sockets and server-side SSE subscriptions never leak.
    if (!doneReading) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Already released (the stream errored).
    }
  }
}

function queryString(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/**
 * Typed client for the daemon's HTTP API (`Authorization: Bearer <token>`). JSON calls reject with
 * `PimonClientError`; streams are async generators that end when `signal` aborts.
 */
export class PimonClient {
  /** `options.baseUrl` without a trailing slash. */
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly onParseError: ((frame: SseFrame, error: unknown) => void) | undefined;

  constructor(options: PimonClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.onParseError = options.onParseError;
  }

  /** Frames of an SSE route parsed as JSON; unparsable frames go to `onParseError` and are skipped. */
  private async *jsonFrames(
    pathname: string,
    options?: { signal?: AbortSignal; lastEventId?: string },
  ): AsyncGenerator<{ frame: SseFrame; value: unknown }> {
    for await (const frame of this.streamSse(pathname, options)) {
      let value: unknown;
      try {
        value = JSON.parse(frame.data);
      } catch (error) {
        this.onParseError?.(frame, error);
        continue;
      }
      // Outside the try: an error thrown into the generator by the consumer is not swallowed.
      yield { frame, value };
    }
  }

  /** Generic authenticated JSON request against any daemon or plugin route. */
  async request<T = unknown>(
    method: string,
    pathname: string,
    body?: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const controller = new AbortController();
    const rawTimeout = options?.timeoutMs ?? this.timeoutMs;
    const timeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 2_147_483_647) : 0;
    const timer = timeout > 0 ? setTimeout(() => controller.abort(new Error(`Request timed out after ${timeout}ms`)), timeout) : undefined;
    const outer = options?.signal;
    const onOuterAbort = () => controller.abort(outer!.reason);
    if (outer) {
      if (outer.aborted) controller.abort(outer.reason);
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${this.token}`,
      };
      let serialized: string | undefined;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        serialized = JSON.stringify(body);
      }
      const res = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: serialized,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      if (!res.ok) {
        const message =
          parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
            ? (parsed as { error: string }).error
            : `HTTP ${res.status} ${res.statusText}`;
        throw new PimonClientError(res.status, message, parsed);
      }
      return parsed as T;
    } finally {
      if (timer) clearTimeout(timer);
      // A long-lived caller signal must not collect one listener per request.
      outer?.removeEventListener("abort", onOuterAbort);
    }
  }

  /** Opens an authenticated SSE stream against the daemon. */
  async *streamSse(
    pathname: string,
    options?: { signal?: AbortSignal; lastEventId?: string },
  ): AsyncGenerator<SseFrame> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "text/event-stream",
    };
    if (options?.lastEventId) headers["last-event-id"] = options.lastEventId;
    const res = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      method: "GET",
      headers,
      signal: options?.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      const message =
        parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : text || `SSE failed with HTTP ${res.status}`;
      throw new PimonClientError(res.status, message, parsed);
    }
    if (!res.body) throw new Error("SSE response had no body");
    yield* parseSseStream(res.body, options?.signal);
  }

  // ---- daemon

  /** `GET /health`; `gc` collects garbage first (daemon run with `node --expose-gc`). */
  health(options?: { gc?: boolean; timeoutMs?: number }): Promise<DaemonHealth> {
    return this.request<DaemonHealth>("GET", `/health${queryString({ gc: options?.gc ? 1 : undefined })}`, undefined, options);
  }

  /** `GET /node`. */
  node(options?: { timeoutMs?: number }): Promise<NodeDetails> {
    return this.request<NodeDetails>("GET", "/node", undefined, options);
  }

  /** Stops the daemon. */
  shutdown(): Promise<{ ok: true }> {
    return this.request<{ ok: true }>("POST", "/shutdown", {});
  }

  /** Registered models, optionally of one provider. */
  models(provider?: string): Promise<ModelInfo[]> {
    return this.request<ModelInfo[]>("GET", `/models${queryString({ provider })}`);
  }

  /** Calls a plugin RPC (`POST /rpc/<name>`). */
  rpc<T = unknown>(name: string, input?: unknown): Promise<T> {
    return this.request<T>("POST", `/rpc/${encodeURIComponent(name)}`, input ?? {});
  }

  // ---- agents

  /** Agents of this daemon (`/agents`); mirrors the plugin `AgentApi`. */
  readonly agents = {
    /** Agents not archived (all with `includeArchived`). */
    list: (options?: { includeArchived?: boolean }): Promise<AgentInfo[]> =>
      this.request<AgentInfo[]>("GET", `/agents${queryString({ all: options?.includeArchived ? 1 : undefined })}`),

    /** The agent with session state and latest turn, or null when unknown. */
    get: async (id: string): Promise<AgentDetails | null> => {
      try {
        return await this.request<AgentDetails>("GET", `/agents/${encodeURIComponent(id)}`);
      } catch (error) {
        if (error instanceof PimonClientError && error.status === 404) return null;
        throw error;
      }
    },

    /** Creates an agent (no tools or extensions: functions cannot cross the wire). */
    create: (input: RemoteCreateAgentInput): Promise<AgentInfo> =>
      this.request<AgentInfo>("POST", "/agents", input),

    /** The entries of the agent's latest turn. */
    timeline: (id: string): Promise<TimelineEntry[]> =>
      this.request<TimelineEntry[]>("GET", `/agents/${encodeURIComponent(id)}/timeline`),

    /** Full conversation messages (Pi message objects). */
    messages: (id: string): Promise<unknown[]> =>
      this.request<unknown[]>("GET", `/agents/${encodeURIComponent(id)}/messages`),

    /** Changes model, mode, title, labels... */
    update: (id: string, patch: UpdateAgentInput): Promise<AgentInfo> =>
      this.request<AgentInfo>("PATCH", `/agents/${encodeURIComponent(id)}`, patch),

    /** Sends a message; `turnId` is set when it starts a turn. */
    send: (id: string, text: string, options?: SendOptions): Promise<{ ok: boolean; turnId?: string }> =>
      this.request<{ ok: boolean; turnId?: string }>("POST", `/agents/${encodeURIComponent(id)}/send`, {
        text,
        ...(options?.behavior ? { behavior: options.behavior } : {}),
        ...(options?.images ? { images: options.images } : {}),
      }),

    /** Archives the agent (closes its session). */
    archive: (id: string): Promise<{ archivedAt: string }> =>
      this.request<{ archivedAt: string }>("POST", `/agents/${encodeURIComponent(id)}/archive`, {}),

    /** Clears `archivedAt`. */
    unarchive: (id: string): Promise<AgentInfo> =>
      this.request<AgentInfo>("POST", `/agents/${encodeURIComponent(id)}/unarchive`, {}),

    /** Removes the agent and its session file for good. */
    delete: (id: string): Promise<{ deleted: boolean }> =>
      this.request<{ deleted: boolean }>("DELETE", `/agents/${encodeURIComponent(id)}`),

    /** Stops the running turn. */
    abort: async (id: string): Promise<void> => {
      await this.request("POST", `/agents/${encodeURIComponent(id)}/abort`, {});
    },

    /** Answers a pending permission request. */
    answerPermission: async (id: string, requestId: string, response: PermissionResponse): Promise<void> => {
      await this.request(
        "POST",
        `/agents/${encodeURIComponent(id)}/permissions/${encodeURIComponent(requestId)}`,
        response,
      );
    },

    /** Live `AgentEvent`s (SSE `/agents/stream`), of one agent with `agentId`. */
    stream: async function* (
      this: PimonClient,
      options?: { agentId?: string; signal?: AbortSignal },
    ): AsyncGenerator<AgentEvent> {
      const pathname = `/agents/stream${queryString({ agentId: options?.agentId })}`;
      for await (const { value } of this.jsonFrames(pathname, { signal: options?.signal })) yield value as AgentEvent;
    }.bind(this),
  };

  // ---- events & logs

  /** The event bus: persisted log, publish and live stream. */
  readonly events = {
    /** Events from the on-disk log, filtered by topic pattern, `since` (ms epoch) and `limit`. */
    log: (options?: { topic?: string; since?: number; limit?: number }): Promise<BusEvent[]> =>
      this.request<BusEvent[]>("GET", `/events/log${queryString(options ?? {})}`),

    /** Publishes with trust `owner`; the topic cannot contain wildcards. */
    publish: (topic: string, payload: JsonValue = null): Promise<BusEvent> =>
      this.request<BusEvent>("POST", "/events/publish", { topic, payload }),

    /** Live events (SSE `/events/stream`); resume with `after`/`lastEventId` (event id) or `since` (ms epoch). */
    stream: async function* (
      this: PimonClient,
      options?: { topic?: string; after?: string; since?: number; lastEventId?: string; signal?: AbortSignal },
    ): AsyncGenerator<BusStreamFrame> {
      const pathname = `/events/stream${queryString({
        topic: options?.topic,
        after: options?.after,
        since: options?.since,
      })}`;
      for await (const { frame, value } of this.jsonFrames(pathname, { signal: options?.signal, lastEventId: options?.lastEventId })) {
        if (frame.event === "gap") {
          const reason =
            value && typeof value === "object" && "reason" in value
              ? (value as { reason: "unknown-id" | "truncated" }).reason
              : "truncated";
          yield { type: "gap", reason };
        } else {
          yield { type: "bus", id: frame.id, event: value as BusEvent };
        }
      }
    }.bind(this),
  };

  /** The host log. */
  readonly logs = {
    /** Live host log lines (SSE `/events`). */
    stream: async function* (this: PimonClient, options?: { signal?: AbortSignal }): AsyncGenerator<string> {
      for await (const frame of this.streamSse("/events", { signal: options?.signal })) {
        let line: string;
        try {
          const parsed = JSON.parse(frame.data);
          line = typeof parsed === "string" ? parsed : frame.data;
        } catch {
          line = frame.data; // a raw line is still a log line
        }
        yield line;
      }
    }.bind(this),
  };

  // ---- schedules

  /** Schedules (`/schedules`), as `EventApi.scheduler`. */
  readonly schedules = {
    /** Every schedule. */
    list: (): Promise<Schedule[]> => this.request<Schedule[]>("GET", "/schedules"),
    /** Adds or replaces a schedule; invalid input answers 400. */
    add: (input: ScheduleInput): Promise<Schedule> => this.request<Schedule>("POST", "/schedules", input),
    /** Removes a schedule (an agent's with `owner`). */
    remove: (id: string, owner?: string): Promise<{ removed: boolean }> =>
      this.request<{ removed: boolean }>("DELETE", `/schedules/${encodeURIComponent(id)}${queryString({ owner })}`),
  };

  // ---- plugins

  /** Plugins in `settings.json`, managed live. */
  readonly plugins = {
    /** Every plugin entry and whether it runs. */
    list: (): Promise<ManagedPluginStatus[]> => this.request<ManagedPluginStatus[]>("GET", "/plugins"),
    /** Adds a module to `settings.json` and starts it (unless `enabled: false`). */
    add: (input: { module: string; options?: Record<string, unknown>; enabled?: boolean }): Promise<ManagedPluginStatus> =>
      this.request<ManagedPluginStatus>("POST", "/plugins", input),
    /** Stops the plugin and removes its entry. */
    remove: (name: string): Promise<{ removed: boolean }> =>
      this.request<{ removed: boolean }>("DELETE", `/plugins/${encodeURIComponent(name)}`),
    /** Starts a disabled plugin and saves `enabled: true`. */
    enable: (name: string): Promise<ManagedPluginStatus> =>
      this.request<ManagedPluginStatus>("POST", `/plugins/${encodeURIComponent(name)}/enable`, {}),
    /** Stops the plugin and saves `enabled: false`. */
    disable: (name: string): Promise<ManagedPluginStatus> =>
      this.request<ManagedPluginStatus>("POST", `/plugins/${encodeURIComponent(name)}/disable`, {}),
    /** Re-imports and restarts the plugin. */
    reload: (name: string): Promise<ManagedPluginStatus> =>
      this.request<ManagedPluginStatus>("POST", `/plugins/${encodeURIComponent(name)}/reload`, {}),
  };

  // ---- peers & federation

  /** Peer daemons, reached through this daemon. */
  readonly peers = {
    /** Configured peers (never their tokens). */
    list: (): Promise<PeerInfo[]> => this.request<PeerInfo[]>("GET", "/peers"),
    /** Adds a peer (saved in `$PIMON_HOME/peers.json`). */
    add: (input: AddPeerInput): Promise<PeerInfo> => this.request<PeerInfo>("POST", "/peers", input),
    /** Removes a peer. */
    remove: (name: string): Promise<{ removed: boolean }> =>
      this.request<{ removed: boolean }>("DELETE", `/peers/${encodeURIComponent(name)}`),
    /** Checks the peer now. */
    ping: (name: string): Promise<PeerInfo> =>
      this.request<PeerInfo>("POST", `/peers/${encodeURIComponent(name)}/ping`, {}),
    /** The peer's models. */
    models: (name: string, provider?: string): Promise<ModelInfo[]> =>
      this.request<ModelInfo[]>("GET", `/peers/${encodeURIComponent(name)}/models${queryString({ provider })}`),
    /** Calls a plugin RPC on the peer. */
    rpc: <T = unknown>(name: string, method: string, input?: unknown): Promise<T> =>
      this.request<T>("POST", `/peers/${encodeURIComponent(name)}/rpc/${encodeURIComponent(method)}`, input ?? {}),
    /** Agents of this daemon (`peer: "local"`) and every enabled peer. */
    federationAgents: (): Promise<FederationAgentsResult> =>
      this.request<FederationAgentsResult>("GET", "/federation/agents"),
    /** Models of this daemon (`peer: "local"`) and every enabled peer. */
    federationModels: (): Promise<FederationModelsResult> =>
      this.request<FederationModelsResult>("GET", "/federation/models"),
    /** The peer's agents (same calls as `agents` except `timeline` and `messages`). */
    agents: (name: string): PeerAgentsClient => {
      const prefix = `/peers/${encodeURIComponent(name)}`;
      return {
        list: (options?: { includeArchived?: boolean }): Promise<AgentInfo[]> =>
          this.request<AgentInfo[]>("GET", `${prefix}/agents${queryString({ all: options?.includeArchived ? 1 : undefined })}`),
        get: async (id: string): Promise<AgentDetails | null> => {
          try {
            return await this.request<AgentDetails>("GET", `${prefix}/agents/${encodeURIComponent(id)}`);
          } catch (error) {
            if (error instanceof PimonClientError && error.status === 404) return null;
            throw error;
          }
        },
        create: (input: RemoteCreateAgentInput): Promise<AgentInfo> =>
          this.request<AgentInfo>("POST", `${prefix}/agents`, input),
        update: (id: string, patch: UpdateAgentInput): Promise<AgentInfo> =>
          this.request<AgentInfo>("PATCH", `${prefix}/agents/${encodeURIComponent(id)}`, patch),
        send: (id: string, text: string, options?: SendOptions): Promise<{ ok: boolean; turnId?: string }> =>
          this.request<{ ok: boolean; turnId?: string }>("POST", `${prefix}/agents/${encodeURIComponent(id)}/send`, {
            text,
            ...(options?.behavior ? { behavior: options.behavior } : {}),
            ...(options?.images ? { images: options.images } : {}),
          }),
        archive: (id: string): Promise<{ archivedAt: string }> =>
          this.request<{ archivedAt: string }>("POST", `${prefix}/agents/${encodeURIComponent(id)}/archive`, {}),
        unarchive: (id: string): Promise<AgentInfo> =>
          this.request<AgentInfo>("POST", `${prefix}/agents/${encodeURIComponent(id)}/unarchive`, {}),
        delete: (id: string): Promise<{ deleted: boolean }> =>
          this.request<{ deleted: boolean }>("DELETE", `${prefix}/agents/${encodeURIComponent(id)}`),
        abort: async (id: string): Promise<void> => {
          await this.request("POST", `${prefix}/agents/${encodeURIComponent(id)}/abort`, {});
        },
        answerPermission: async (id: string, requestId: string, response: PermissionResponse): Promise<void> => {
          await this.request(
            "POST",
            `${prefix}/agents/${encodeURIComponent(id)}/permissions/${encodeURIComponent(requestId)}`,
            response,
          );
        },
        stream: async function* (
          this: PimonClient,
          options?: { agentId?: string; signal?: AbortSignal },
        ): AsyncGenerator<AgentEvent> {
          const pathname = `${prefix}/agents/stream${queryString({ agentId: options?.agentId })}`;
          for await (const { value } of this.jsonFrames(pathname, { signal: options?.signal })) yield value as AgentEvent;
        }.bind(this),
      };
    },
  };
}
