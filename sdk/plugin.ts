// The one public contract a pimon plugin builds on. A plugin is a module whose default export (or
// `plugin` export) is a `PimonPlugin`; the daemon loads the ones listed in
// `$PIMON_HOME/settings.json` (`plugins`) and hands each a `PluginContext`.
//
// Plugins import only this file. Core (daemon/, host/, events/, sdk/) knows nothing about any
// plugin: prompts, tools, UI and workflows all come from plugins.
// Note: `// -------- <section>` headings below drive `scripts/gen-docs.ts` when generating `docs/reference/sdk.md`.
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { z } from "zod";

/** The SDK's own zod, so a plugin outside this repository builds its tool schemas with the same instance. */
export { z } from "zod";
import type { BusEvent, EventTrust, JsonValue, PublishInput } from "../events/bus.ts";
import type { Rule } from "../events/rules.ts";
import type { Schedule } from "../events/scheduler.ts";
import type { RouteRegistrar, RouteRequest, RouteResponse, SourceConfig, SourceType } from "../events/sources.ts";
import type { PermissionRequest } from "../host/tool-requests.ts";
import type { AgentEventBase, CoreEventMap, CoreTopic, RuleReportBase } from "../events/catalog.ts";

export type { ExtensionAPI, ExtensionFactory };
export type { AgentEventBase, CoreEventMap, CoreTopic, RuleReportBase };
export type { BusEvent, EventTrust, JsonValue, PublishInput, Rule, Schedule, SourceConfig, SourceType };
export type { RouteRegistrar, RouteRequest, RouteResponse, PermissionRequest };

/** Plain JSON object, as agent metadata and request payloads carry. */
export type Json = Record<string, unknown>;

// ---------------------------------------------------------------- plugin

/** Major plugin API contract version. Breaking changes bump this integer. */
export const PLUGIN_API_VERSION = 1 as const;
/** Semver of the pimon plugin SDK. Additive features bump minor; fixes bump patch. */
export const PLUGIN_SDK_VERSION = "0.1.0";

/**
 * A plugin module's default (or `plugin`) export. The daemon calls `start` on every load (daemon
 * start, `pimon plugin add`, `enable`, `reload`).
 */
export interface PimonPlugin {
  /** Unique, `[a-z0-9][a-z0-9._-]*`; also the plugin's data directory name. */
  name: string;
  /** Must be `PLUGIN_API_VERSION`. */
  apiVersion: 1;
  /** Optional human-readable plugin version (e.g. "0.2.0"). */
  version?: string;
  /** Optional short summary shown by `pimon plugin list`. */
  description?: string;
  /** Minimum `PLUGIN_SDK_VERSION` semver required (e.g. "0.1.0"). Older daemons refuse to load it. */
  minSdkVersion?: string;
  /** Registers routes, hooks, tools and subscriptions. A throw fails the load and undoes what was registered. */
  start(ctx: PluginContext): PluginHandle | Promise<PluginHandle>;
}

/** What `PimonPlugin.start` returns. */
export interface PluginHandle {
  /** Runs on stop, reload or daemon shutdown: after `ctx.signal` aborts, before the automatic cleanup. */
  stop?(): void | Promise<void>;
  /**
   * Directories under `ctx.dataDir` (relative to it) that agents' file tools may use although the
   * daemon home is otherwise off limits (e.g. documents agents read and write). A path that leaves
   * `ctx.dataDir` (`..`, absolute, or through a symlink) fails the plugin's start.
   */
  protectedExceptions?: string[];
}

/** Identity of a daemon node. */
export interface DaemonNodeInfo {
  /** Stable identifier for this daemon home (`$PIMON_HOME/node-id`). */
  id: string;
  /** Human-readable node name (`settings.nodeName` or host name). */
  name: string;
}

/**
 * What a plugin gets in `start`. Registrations made through it are removed automatically when the
 * plugin stops or reloads: hooks, RPC handlers, HTTP routes, bus subscriptions, reserved topics, tool
 * grants, source types and started sources, agent and peer-agent subscriptions, registered model
 * providers and protected exceptions. Not undone: schedules (`events.scheduler.add`), bus state
 * (`events.state.set`), published events and created agents.
 */
export interface PluginContext {
  /** Create, drive and observe agents. */
  agents: AgentApi;
  /** Model catalog, providers and credentials. */
  models: ModelsApi;
  /** Agent lifecycle hooks (`HookMap`). */
  hooks: HookApi;
  /** Named RPC handlers, also served at `POST /rpc/<name>`. */
  rpc: RpcApi;
  /** The event bus, shared state, rules, schedules and sources. */
  events: EventApi;
  /** Daemon-to-daemon federation API for interacting with configured remote pimon peers. */
  peers: PeerApi;
  /** Routes on the daemon's HTTP API, served under `/plugins/<name>/`. */
  http: RouteRegistrar;
  /** This plugin's own data directory (`$PIMON_HOME/plugins/<name>`). */
  dataDir: string;
  /** Semver of the running pimon plugin SDK (matches `PLUGIN_SDK_VERSION`). */
  sdkVersion: string;
  /** Identity of the local daemon node. */
  node: DaemonNodeInfo;
  /** Writes a line to the daemon log, prefixed with the plugin name. */
  log(line: string): void;
  /** Aborted when this plugin stops or reloads, or when the daemon stops. */
  signal: AbortSignal;
  /** `options` from the plugin's `settings.json` entry. */
  options: Record<string, unknown>;
}

// ---------------------------------------------------------------- models

/** A model in the daemon's catalog. */
export interface ModelInfo {
  /** Pi provider id, e.g. `anthropic`. */
  provider: string;
  /** Model id within the provider. */
  id: string;
  /** `<provider>/<id>`, as `CreateAgentInput.model` expects. */
  ref: string;
  /** Display name. */
  name: string;
  /** Supports thinking levels. */
  reasoning: boolean;
  /** Context window, in tokens. */
  contextWindow?: number;
  /** Maximum output tokens. */
  maxTokens?: number;
  /** Input kinds, e.g. `["text", "image"]`. */
  input?: string[];
  /** Supported thinking levels, e.g. `["off", "minimal", "low", "medium", "high", "xhigh"]`; `["off"]` when not reasoning. */
  thinkingLevels?: string[];
}

/** A model provider and its auth state. */
export interface ProviderInfo {
  id: string;
  /** Display name. */
  name: string;
  /** Has usable credentials. */
  configured: boolean;
  /** The credentials come from an OAuth sign-in. */
  usingOAuth: boolean;
  /** True when the provider defines an interactive OAuth sign-in flow. */
  supportsOAuth: boolean;
  /** Models registered for it. */
  modelCount: number;
}

/** How `ModelsApi.login` signs in. */
export type AuthType = "api_key" | "oauth";

/** A question a login flow asks the person, answered through `AuthInteraction.prompt`. */
export type AuthPrompt = { signal?: AbortSignal } & (
  | { type: "text"; message: string; placeholder?: string }
  | { type: "secret"; message: string; placeholder?: string }
  | { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] }
  | { type: "manual_code"; message: string; placeholder?: string }
);

/** Progress a login flow reports through `AuthInteraction.notify`. */
export type AuthEvent =
  | { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      openBrowserOnConfirm?: boolean;
      copyCodeOnConfirm?: boolean;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: "progress"; message: string };

/** The UI side of a login flow. */
export interface AuthInteraction {
  /** Cancels the flow. */
  signal?: AbortSignal;
  /** Asks the person; resolves with the answer. */
  prompt(prompt: AuthPrompt): Promise<string>;
  /** Shows progress, a link or a device code. */
  notify(event: AuthEvent): void;
}

/** `ctx.models`: the model catalog, providers and credentials. */
export interface ModelsApi {
  /** All models currently registered (optionally filtered by provider id). */
  list(providerId?: string): ModelInfo[];
  /** Models whose provider currently has usable auth. */
  available(providerId?: string): Promise<ModelInfo[]>;
  /** All registered providers and their auth state. */
  providers(): ProviderInfo[];
  /** Refreshes provider catalogs and availability. */
  refresh(options?: { providers?: string[]; allowNetwork?: boolean }): Promise<void>;
  /** Registers a Pi native provider; returns its removal. Cleaned up on plugin stop. */
  registerNativeProvider(provider: unknown): () => void;
  /** Registers a Pi compatible provider config; returns its removal. Cleaned up on plugin stop. */
  registerProvider(providerId: string, config: unknown): () => void;
  /** Sets or clears a runtime API key for a provider. */
  setApiKey(providerId: string, apiKey: string | null): Promise<void>;
  /** Runs Pi's native provider login flow (`api_key` or `oauth`) and persists credentials in auth.json. */
  login(
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: { agentName?: string; getDeviceId?: () => string },
  ): Promise<void>;
  /** Removes stored credentials for a provider. */
  logout(providerId: string): Promise<void>;
}

// ---------------------------------------------------------------- agents

/** Session state; `closed` means no live session (the next send reopens it). */
export type AgentStatus = "initializing" | "running" | "idle" | "closed";
/** Permission mode id; see `AGENT_MODES`. */
export type ModeId = "default" | "plan" | "full";
/** Pi thinking levels. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Permission modes every agent has: `default` asks before edits and commands. */
export const AGENT_MODES: ReadonlyArray<Readonly<{ id: ModeId; label: string }>> = Object.freeze(
  [
    { id: "default", label: "Ask before edits and commands" },
    { id: "plan", label: "Plan (read-only)" },
    { id: "full", label: "Full access" },
  ].map((mode) => Object.freeze(mode as { id: ModeId; label: string })),
);

/**
 * What an agent's system prompt is built on, before `systemPrompt` and `appendSystemPrompt` are added:
 *  - `minimal`: pimon's short default prompt (or the `defaultSystemPrompt` setting) instead of Pi's stock one.
 *  - `pi`: Pi's stock coding-agent prompt (tool list, rules, Pi docs).
 *  - `provider`: the provider harness's own prompt (e.g. a CLI-backed provider's built-in one); no
 *    pimon/Pi preamble. On plain API providers, which have no harness prompt, this is `none`.
 *  - `none`: no base prompt; only the addendum, skills, cwd and project context reach the model.
 */
export const SYSTEM_PROMPT_BASES = ["minimal", "pi", "provider", "none"] as const;
export type SystemPromptBase = (typeof SYSTEM_PROMPT_BASES)[number];

/** What pimon adds to a native provider's stream options as `options.pimon` (session-scoped calls only). */
export interface PimonProviderOptions {
  /** The calling agent's effective `SystemPromptBase`. */
  systemPromptBase?: SystemPromptBase;
}

/** A copy of an agent's record; changing it changes nothing. */
export interface AgentInfo {
  /** `agent-<n>`; never reused. */
  id: string;
  /** Always `pi`. */
  provider: string;
  /** `<piProvider>/<modelId>`, e.g. `anthropic/claude-sonnet-5-5`. */
  model: string | null;
  /** Working directory. */
  cwd: string;
  /** The workspace the host groups `cwd` under. */
  workspaceId: string | null;
  /** The agent that created this one, or null. */
  parentId: string | null;
  status: AgentStatus;
  title: string | null;
  /** A helper agent: stays off the bus's `agent/*` topics. */
  background: boolean;
  /** Short string tags, e.g. for filtering. */
  labels: Record<string, string>;
  /** Free-form data plugins attach (`AgentApi.setMetadata`). */
  metadata: Json;
  /** Permission requests waiting for an answer. */
  pendingPermissions: PermissionRequest[];
  /** ISO time, or null when not archived. */
  archivedAt: string | null;
  /** The running turn, if any. */
  activeTurn: { turnId: string; startedAt: string } | null;
  /** Permission mode id (`AGENT_MODES`). */
  currentModeId: string | null;
  /** Requested thinking level. */
  thinkingLevel: string | null;
  /** Pi session JSONL path on disk, once opened. */
  sessionFile: string | null;
  /** Opaque options the creator passed; the host only stores them. */
  options: Json | null;
  /** ISO time. */
  createdAt: string;
  /** ISO time of the last change. */
  updatedAt: string;
}

/** An MCP server reached over Streamable HTTP. Legacy SSE is not supported. */
export interface McpHttpServerSpec {
  type?: "http";
  /** `http:` or `https:`. */
  url: string;
  /** Sent with every request, e.g. `Authorization`. */
  headers?: Record<string, string>;
}

/** An MCP server the host starts as a local program speaking MCP over stdin/stdout. */
export interface McpStdioServerSpec {
  type: "stdio";
  command: string;
  args?: string[];
  /** Added to the program's environment, which otherwise is the daemon's own (`process.env`). */
  env?: Record<string, string>;
}

/**
 * An MCP server declared for one agent. Its tools reach the model as `mcp__<server>__<tool>` and,
 * like built-in tools, go through `agent.permission.decide`. Strings holding `$` or starting with `!`
 * are refused (Pi would expand them as env vars or run them as commands); a leading `~` in a stdio
 * `command`/`args` names the daemon user's home directory.
 */
export type McpServerSpec = McpHttpServerSpec | McpStdioServerSpec;

/** `CreateAgentInput` over HTTP (the client SDK, peers): functions cannot cross the wire. */
export type RemoteCreateAgentInput = Omit<CreateAgentInput, "tools" | "extensions">;

/** What `AgentApi.create` takes. */
export interface CreateAgentInput {
  /** `<provider>/<modelId>`, as `ModelInfo.ref`. */
  model: string;
  /** Working directory; or a `workspaceId` the host already knows. */
  cwd?: string;
  workspaceId?: string;
  /** The creating agent; such children gate reads by default. */
  parentId?: string;
  title?: string | null;
  /** Background/helper agents stay off the event bus's `agent/*` lifecycle topics and get no `ask_user` tool. */
  background?: boolean;
  /** Sent as the first message once the session is open. */
  prompt?: string;
  /** Free-form data (`AgentInfo.metadata`). */
  metadata?: Json;
  /** Short string tags (`AgentInfo.labels`). */
  labels?: Record<string, string>;
  /** Permission mode; default `default`. */
  modeId?: ModeId | (string & {});
  /** A Pi thinking level; other values are kept (in `info.thinkingLevel`) but not applied. */
  thinkingLevel?: ThinkingLevel | (string & {});
  /** Replaces Pi's system prompt, or is appended to it. Kept across restarts. */
  systemPrompt?: { mode: "replace" | "append"; text: string };
  /** Base of the system prompt (default: the `defaultSystemPromptBase` setting). Kept across restarts. */
  systemPromptBase?: SystemPromptBase;
  /** Pi compaction on or off for this agent (overrides settings). */
  compaction?: boolean;
  /** Reads (read/grep/find/ls) also ask permission. Default: on for agents with a parent. */
  gateReads?: boolean;
  /** Built-in tools (`bash`, `write`, `ask_user`, ...) this agent does not get. Kept across restarts. */
  disabledTools?: string[];
  /** Skill directories loaded for this agent's Pi session. Kept across restarts. */
  skillPaths?: string[];
  /**
   * Extra tools for this agent while this daemon process runs; after a restart, add durable tools
   * in `agent.open.before` instead (functions cannot be saved).
   */
  tools?: AgentToolDefinition[];
  /**
   * Extra Pi extension factories for this agent while this daemon process runs; after a restart,
   * add durable extensions in `agent.open.before` instead.
   */
  extensions?: ExtensionFactory[];
  /**
   * MCP servers by name (`[A-Za-z0-9_-]{1,64}`), held in this daemon process's memory only: never
   * saved, never in `AgentInfo` or events. Gone after a daemon restart, archive or delete; declare
   * them again with `AgentApi.update`.
   */
  mcpServers?: Record<string, McpServerSpec>;
  /** Opaque data, stored as `AgentInfo.options`. */
  options?: Json;
}

/** What `AgentApi.update` takes; absent keys stay as they are, `null` clears. */
export interface UpdateAgentInput {
  model?: string;
  thinkingLevel?: ThinkingLevel | (string & {}) | null;
  modeId?: ModeId | (string & {});
  cwd?: string;
  title?: string | null;
  compaction?: boolean;
  gateReads?: boolean;
  disabledTools?: string[];
  skillPaths?: string[];
  systemPrompt?: { mode: "replace" | "append"; text: string } | null;
  /** `null` goes back to the daemon default. */
  systemPromptBase?: SystemPromptBase | null;
  /** Merges into the agent's labels; a `null` value deletes the key. */
  labels?: Record<string, string | null>;
  /**
   * Replaces every declared MCP server (`CreateAgentInput.mcpServers`); `null` or `{}` removes them.
   * The same servers again change nothing (also mid-turn). Different ones reopen the session: while a
   * turn runs or waits for approval that is a conflict (HTTP 409), and nothing else in the update
   * applies either. Servers connect when the session opens and close when it closes.
   */
  mcpServers?: Record<string, McpServerSpec> | null;
}

/** An image sent with a message or returned by a tool. */
export interface ImageAttachment {
  mimeType: string;
  /** Base64-encoded image bytes. */
  data: string;
}

/** Options for `AgentApi.send`. */
export interface SendOptions {
  /** With a turn running: steer it (default), queue after it, or interrupt it. */
  behavior?: "steer" | "queue" | "interrupt";
  /** Optional image attachments for this message. */
  images?: ImageAttachment[];
}

/** An answer to a `PermissionRequest`. */
export interface PermissionResponse {
  behavior: "allow" | "deny";
  /** Told to the model when denied. */
  message?: string;
  /**
   * Required to allow a `kind: "question"` request: `{ answers: { [header]: string } }` with at
   * least one of its headers (else the answer is refused and the request stays pending). Unknown
   * headers are dropped and each answer is cut at 10,000 characters; the resolved response carries
   * the request's `input` plus the kept `answers`. Ignored for `kind: "tool"` requests.
   */
  updatedInput?: Json;
  /** True when the request was cancelled by abort, timeout, close, archive, delete, or daemon restart. */
  cancelled?: boolean;
  /** Machine-readable cancellation reason when `cancelled` is true (e.g. `"timeout"`, `"aborted"`, `"daemon_restarted"`). */
  reason?: string;
  [key: string]: unknown;
}

/** One item of an agent's latest turn. */
export interface TimelineEntry {
  turnId: string | null;
  /** A timeline item (message, tool call, ...). */
  item: Json;
}

/** Token usage of one assistant message. */
export interface MessageUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: number;
}

/** How full the context window is. */
export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** Result of `AgentApi.compact`. */
export interface CompactionSummary {
  summary: string;
  tokensBefore: number;
}

/** How a turn ended. */
export type TurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string } }
  | { kind: "canceled"; reason: string };

/** Live agent state, for UIs and protocol adapters. */
export type AgentEvent =
  | { type: "created" | "updated" | "archived" | "closed" | "deleted"; agentId: string }
  | { type: "status"; agentId: string; status: AgentStatus }
  | { type: "turn.started"; agentId: string; turnId: string }
  | { type: "turn.ended"; agentId: string; turnId: string | null; outcome: TurnOutcome }
  | { type: "permission.requested"; agentId: string; request: PermissionRequest }
  /** Also sent with `response.cancelled: true` (a deny) when an abort, archive or close drops the request. */
  | { type: "permission.resolved"; agentId: string; requestId: string; response: PermissionResponse }
  | { type: "timeline"; agentId: string; turnId: string | null; item: Json }
  | { type: "delta"; agentId: string; turnId: string | null; text: string }
  | { type: "thinking"; agentId: string; turnId: string | null; phase: "start" | "delta" | "end"; text?: string }
  | { type: "tool.start"; agentId: string; turnId: string | null; callId: string; toolName: string; args: Json }
  | {
      type: "tool.end";
      agentId: string;
      turnId: string | null;
      callId: string;
      toolName: string;
      isError: boolean;
      durationMs?: number;
      text?: string;
      images?: ImageAttachment[];
    }
  | {
      type: "message.end";
      agentId: string;
      turnId: string | null;
      role: "user" | "assistant";
      text: string;
      stopReason?: string;
      usage?: MessageUsage;
      context?: ContextUsageInfo;
    };

/** `ctx.agents`: create, drive and observe agents. Most calls throw for an unknown id; `get` returns null. */
export interface AgentApi {
  /** Agents not archived (all with `includeArchived`), most recently updated first. */
  list(options?: { includeArchived?: boolean }): AgentInfo[];
  /** A copy of the agent's record, or null. */
  get(id: string): AgentInfo | null;
  /** Creates the agent, opens its session, then sends `prompt` if given. */
  create(input: CreateAgentInput): Promise<AgentInfo>;
  /** Updates mutable agent settings (model, thinking, mode, cwd, title, prompt, etc.). */
  update(id: string, patch: UpdateAgentInput): Promise<AgentInfo>;
  /**
   * `turnId` is the id `turn.started` will carry when this send starts a turn (now or once a turn
   * slot frees); absent when it steers or queues into a running turn.
   */
  send(id: string, text: string, options?: SendOptions): Promise<{ turnId?: string }>;
  /** Closes the session and hides the agent from `list`; its own rules and schedules are dropped. */
  archive(id: string): Promise<{ archivedAt: string }>;
  /** Clears `archivedAt` (no-op when not archived); the session reopens on the next send. */
  unarchive(id: string): Promise<AgentInfo>;
  /** Stops the session and removes the agent, its record and its own session file for good. */
  delete(id: string): Promise<{ deleted: boolean }>;
  /** Answers a pending permission request. */
  answerPermission(id: string, requestId: string, response: PermissionResponse): Promise<void>;
  /** Merges into the agent's metadata; a `null` value deletes the key. */
  setMetadata(id: string, patch: Json): Promise<void>;
  /** Closes and reopens the session (hooks run again, e.g. new tools, extensions or prompt). */
  reload(id: string): Promise<void>;
  /** Manually compacts the session context. */
  compact(id: string, instructions?: string): Promise<CompactionSummary>;
  /** Clears the session history and starts fresh on the next turn. */
  reset(id: string): Promise<void>;
  /** Stops the running turn, if any. */
  abort(id: string): Promise<void>;
  /** The entries of the agent's latest turn. */
  timeline(id: string): TimelineEntry[];
  /** Full conversation messages from the live session or persisted Pi session file. */
  messages(id: string): unknown[];
  /** Current context window usage if the session is open. */
  contextUsage(id: string): ContextUsageInfo | null;
  /** Live `AgentEvent`s of every agent; returns the unsubscribe. */
  subscribe(listener: (event: AgentEvent) => void): () => void;
  /** The workspace id the host uses for a working directory. */
  workspaceOf(cwd: string): string;
  /** Same as `AGENT_MODES`. */
  readonly modes: typeof AGENT_MODES;
}

// ---------------------------------------------------------------- tools

/** What a tool returns to the model. */
export interface AgentToolResult {
  /** What the model reads; defaults to `structuredContent` as JSON. */
  text?: string;
  /** Machine-readable result. */
  structuredContent?: unknown;
  /** Reports the call as failed (the model sees `text` as the error). */
  isError?: boolean;
}

/** Passed to a tool's `execute`. */
export interface AgentToolContext {
  /** The calling agent. */
  agent: HookAgent;
  /** Aborted when the turn stops. */
  signal: AbortSignal;
}

/**
 * A custom agent tool; build it with `defineAgentTool`. Plugin tools skip the daemon-home guard and
 * the mode's default (they are allowed in every mode, plan too), but each call goes through
 * `agent.permission.decide` with `defaultDecision: "allow"` and `request.metadata.source === "plugin"`,
 * so a hook can deny or ask. Still check the caller yourself.
 */
export interface AgentToolDefinition {
  /** Snake case, unique per agent, never a built-in tool's name. */
  name: string;
  /** Display label. */
  title?: string;
  /** What the model reads to decide when to call it. */
  description: string;
  /** Zod schema of the arguments; the input is parsed with it before `execute`. */
  input: z.ZodType;
  /** Runs the call; a throw becomes an error result. */
  execute(input: unknown, context: AgentToolContext): AgentToolResult | Promise<AgentToolResult>;
}

/** Checks the name (snake case, up to 64 characters, as model APIs accept) and types `execute`'s input from the schema. */
export function defineAgentTool<Input extends z.ZodType, Context extends AgentToolContext = AgentToolContext>(tool: {
  name: string;
  title?: string;
  description: string;
  input: Input;
  execute(input: z.output<Input>, context: Context): AgentToolResult | Promise<AgentToolResult>;
}): AgentToolDefinition {
  if (tool.name.length > 64 || !/^[a-z][a-z0-9_]*$/.test(tool.name)) throw new Error(`Bad tool name: ${tool.name}`);
  return tool as unknown as AgentToolDefinition;
}

// ---------------------------------------------------------------- hooks

/** The agent a hook sees. */
export interface HookAgent {
  id: string;
  workspaceId: string | null;
  parentId: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  title: string | null;
  readonly background: boolean;
  labels: Record<string, string>;
  metadata: Json;
}

/** What `agent.open.before` sees and may return a changed copy of. */
export interface OpenRequest {
  /** The agent whose session opens. */
  agentId: string;
  workspaceId: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  /** First open, a reopen after a close or reset, or `AgentApi.reload`. */
  reason: "create" | "resume" | "refresh";
  title: string | null;
  background: boolean;
  labels: Record<string, string>;
  metadata: Json;
  /** Appended to the system prompt, in order. */
  appendSystemPrompt: string[];
  /** Tools of this session; append yours. */
  tools: AgentToolDefinition[];
  /** Pi extension factories attached after pimon's built-in guard/permission extension. */
  extensions: ExtensionFactory[];
  /** Skill directories loaded into this session (in isolation from global `~/.pi`). */
  skillPaths: string[];
  /**
   * The effective prompt base (agent's, else the daemon default); return another to override it.
   * Always set by the host; left out of a returned request, the host keeps its own value.
   */
  systemPromptBase?: SystemPromptBase;
}

/** A verdict from `agent.permission.decide`. */
export type PermissionDecision =
  | { decision: "allow" }
  | { decision: "ask" }
  | { decision: "deny"; message?: string };

/** Delivered at least once: kept on disk until every handler succeeded, re-fired after a crash. */
export interface Durable {
  /** Stable across redeliveries: dedupe on it. */
  deliveryId: string;
  /** True on a second or later delivery. */
  redelivered: boolean;
}

/**
 * Agent lifecycle hooks (`ctx.hooks.on`). `agent.open.before` and `agent.permission.decide` are
 * awaited, handler by handler in registration order, and their throws are not caught: the open (or
 * tool call) fails. Every other hook is fire-and-forget: handlers run concurrently, the agent does not
 * wait, and a throw is only logged. Durable hooks (`Durable` in the payload) are journaled before any
 * handler runs; when a handler fails or the daemon dies, the next start delivers them to every handler
 * again (at most 5 deliveries). One fired while the daemon shuts down waits for the next start.
 */
export interface HookMap {
  /**
   * Before a session opens. Return a changed copy of `request` to add tools, extensions, skills or
   * system prompt; the next handler sees the change.
   */
  "agent.open.before": (payload: { request: OpenRequest }) => OpenRequest | void | Promise<OpenRequest | void>;
  /** A new agent's first session opened; its initial prompt is not sent yet. */
  "agent.create.after": (payload: { agent: HookAgent }) => unknown;
  /** A live session closed (idle close, reload, reset, shutdown); not fired on archive or delete. */
  "agent.close.after": (payload: { agent: HookAgent }) => unknown;
  /** After `agents.delete`; the agent is already gone (not delivered again after a crash). */
  "agent.delete.after": (payload: { agent: HookAgent }) => unknown;
  /** An agent was archived (its session closed). Durable. */
  "agent.archive.after": (payload: { agent: HookAgent; archivedAt: string | null } & Durable) => unknown;
  /** A turn is starting. */
  "agent.turn.before": (payload: { agent: HookAgent; turnId: string }) => unknown;
  /** A turn ended: completed, failed or canceled. Durable. */
  "agent.turn.after": (
    payload: {
      agent: HookAgent;
      /** Null for a turn the daemon died in before it had an id. */
      turnId: string | null;
      outcome: TurnOutcome;
    } & Durable,
  ) => unknown;
  /**
   * Pre-gate decision (awaited, may be async) for a tool call: built-in tools (after the
   * non-overridable daemon-home guard) and plugin tools (`request.metadata.source === "plugin"`,
   * `defaultDecision` always `"allow"`; return nothing for them unless you mean to gate them).
   * Returning a decision overrides `defaultDecision`; `deny` wins immediately, `ask` beats `allow`
   * across plugins. Each handler gets the decision so far as `defaultDecision`. An `ask_user` call
   * (`request.kind === "question"`) starts at `"ask"` in every mode and `allow` is ignored for it
   * (only the person can answer); `deny` (with its message) and `ask` apply.
   */
  "agent.permission.decide": (payload: {
    agent: HookAgent;
    request: PermissionRequest;
    defaultDecision: "allow" | "deny" | "ask";
  }) => PermissionDecision | void | Promise<PermissionDecision | void>;
  /** A request is put to the person (the decision was `ask`) and the tool call waits for the answer. */
  "agent.permission.before": (payload: { agent: HookAgent; request: PermissionRequest }) => unknown;
  /** A request was answered, or ended unanswered: `resolution.reason` is "timeout" after `permissionTimeoutMs`. */
  "agent.permission.after": (payload: { agent: HookAgent; requestId: string; resolution: PermissionResponse }) => unknown;
}

/** One of the ten lifecycle hook names. */
export type HookName = keyof HookMap;
/** The payload a hook's handler receives. */
export type HookPayload<K extends HookName> = Parameters<HookMap[K]>[0];

/** `ctx.hooks`. */
export interface HookApi {
  /** Registers a handler; returns its removal (also run when the plugin stops). */
  on<K extends HookName>(name: K, handler: HookMap[K]): () => void;
}

// ---------------------------------------------------------------- RPC

/** Passed to an RPC handler. */
export interface RpcContext {
  /** Aborted when the owning plugin stops/reloads or the daemon stops. */
  signal: AbortSignal;
}

/** `ctx.rpc`: named handlers shared by every plugin and the HTTP API. A name has one handler at a time. */
export interface RpcApi {
  /** Dotted lowercase names (`chat.state`); callable at `POST /rpc/<name>` with the daemon token. */
  handle(name: string, handler: (input: unknown, ctx: RpcContext) => unknown): () => void;
  /** Calls any plugin's handler in process; throws for an unknown name. */
  call<T = unknown>(name: string, input?: unknown): Promise<T>;
}

// ---------------------------------------------------------------- events

/** The rule wake-up behind an agent's current work (`EventApi.ancestry`). */
export interface Ancestry {
  /** Rule id, or `schedule:<key>`. */
  wokenBy: string;
  /** The event that woke the agent. */
  causationId: string;
  /** Steps from the outside cause; rules stop firing at `MAX_HOP` (4). */
  hop: number;
  /** Ids of the rules that led here, oldest first. */
  chain: string[];
}

/** What `scheduler.add` takes (mirrors `ScheduleSchema` in events/scheduler.ts). Exactly one of `cron`, `everyMinutes`, `at`. */
export interface ScheduleInput {
  /** `[a-z0-9][a-z0-9._-]{0,63}` */
  id: string;
  /** The agent the schedule belongs to and wakes; absent for the person's own schedules. */
  owner?: string;
  /** Five-field cron in the daemon's local time. */
  cron?: string;
  /** Interval, counted from when the schedule was added. */
  everyMinutes?: number;
  /** ISO time with offset; fires once, then the schedule is removed. */
  at?: string;
  /** Sent to the owner when the schedule fires (needs `owner`). Without it the schedule only publishes. */
  task?: string;
  /** Replay one cron run missed while the daemon was down (within a week). Default false. */
  catchUp?: boolean;
  /** Default true. */
  enabled?: boolean;
}

/**
 * `ctx.events`: the daemon's event bus. Patterns use MQTT wildcards: `+` is one level, `#` (last)
 * the rest. Core's own topics are listed in `CoreEventMap`.
 */
export interface EventApi {
  /** Plugins publish with trust `internal` unless they say otherwise. */
  publish(input: PublishInput): BusEvent;
  /** Calls `listener` for each matching event, causes before effects; returns the unsubscribe. */
  subscribe(pattern: string, listener: (event: BusEvent) => void | Promise<void>): () => void;
  /** The last `limit` (default 50) matching events of the in-memory ring (500 events). */
  recent(pattern?: string, limit?: number): BusEvent[];
  /** Shared key/value state, saved to disk; keys cannot contain `+` or `#`. */
  state: {
    /** A copy of the value, or `undefined`. */
    get(key: string): JsonValue | undefined;
    /** `undefined` deletes; a change publishes `state/<key>`. */
    set(key: string, value: JsonValue | undefined): void;
  };
  /** The rule wake-up an agent is acting under, so what it publishes keeps the chain and hop. */
  ancestry(agentId: string): Ancestry | null;
  /** Topic prefixes (`chat/`) agents may not publish through `bus_publish`. */
  reserveTopics(prefixes: string[]): () => void;
  /** Gives the bus and schedule tools to agents the predicate picks when their session opens. */
  grantTools(predicate: (request: OpenRequest) => boolean): () => void;
  /** The person's and the agents' rules (`rules.json` and agent rule files). */
  rules: {
    list(): Rule[];
    /** Re-reads the rule files; publishes `bus/rules/loaded` or `bus/rules/invalid`. */
    reload(): void;
  };
  /** Persistent schedules that publish `schedule/<id>`. They outlive the plugin: remove yours on stop if they should not. */
  scheduler: {
    /** All schedules, or one owner's. */
    list(owner?: string): Schedule[];
    /** Adds, or replaces (same id and owner); throws on invalid input or a past `at`. */
    add(input: ScheduleInput): Schedule;
    /** True when a schedule was removed. */
    remove(id: string, owner?: string): boolean;
  };
  /** Outside event sources (`webhook` is built in). */
  sources: {
    /** Also reserves the topic prefix `<type>/`; the result unregisters both. */
    registerType(type: SourceType): () => void;
    /** Resolves to the source's stop (also run when the plugin stops); a failure publishes `source/failed`. */
    start(config: SourceConfig): Promise<() => void>;
  };
}

// ---------------------------------------------------------------- peers (daemon-to-daemon)

/** A configured remote daemon and what the last check saw. */
export interface PeerInfo {
  name: string;
  /** Base URL of its HTTP API. */
  url: string;
  enabled: boolean;
  status: "online" | "offline" | "unknown";
  /** The peer's `DaemonNodeInfo.id`. */
  nodeId?: string;
  nodeName?: string;
  sdkVersion?: string;
  /** Round trip of the last check. */
  latencyMs?: number;
  /** ISO time. */
  lastCheckedAt?: string;
  /** Why the last check or bridge failed. */
  error?: string;
  /** Topic patterns bridged in as `peer/<name>/<topic>`. */
  bridgeEvents?: string[];
}

/** `AgentApi` on a peer, over HTTP: every call is async. */
export interface PeerAgentProxy {
  list(options?: { includeArchived?: boolean }): Promise<AgentInfo[]>;
  get(id: string): Promise<(AgentInfo & { session?: unknown; timeline?: TimelineEntry[] }) | null>;
  create(input: RemoteCreateAgentInput): Promise<AgentInfo>;
  update(id: string, patch: UpdateAgentInput): Promise<AgentInfo>;
  send(id: string, text: string, options?: SendOptions): Promise<{ turnId?: string }>;
  archive(id: string): Promise<{ archivedAt: string }>;
  unarchive(id: string): Promise<AgentInfo>;
  delete(id: string): Promise<{ deleted: boolean }>;
  abort(id: string): Promise<void>;
  answerPermission(id: string, requestId: string, response: PermissionResponse): Promise<void>;
  subscribe(listener: (event: AgentEvent) => void, options?: { agentId?: string }): () => void;
}

/** `ctx.peers`: the configured remote daemons (`$PIMON_HOME/peers.json`, seeded from `settings.json` `peers`). */
export interface PeerApi {
  /** All configured remote peers and their last known reachability. Never exposes auth tokens. */
  list(): PeerInfo[];
  get(name: string): PeerInfo | null;
  /** Actively checks a peer's `/node` and `/health` endpoints and updates its status. */
  ping(name: string): Promise<PeerInfo>;
  /** Lists models available on the given peer daemon. */
  models(name: string, provider?: string): Promise<ModelInfo[]>;
  /** Remote agent operations proxied to the given peer daemon. */
  agents(name: string): PeerAgentProxy;
  /** Calls a plugin RPC on the given peer daemon. */
  rpc<T = unknown>(name: string, method: string, input?: unknown): Promise<T>;
  /** Publishes an event onto the given peer daemon's bus. */
  publish(name: string, topic: string, payload?: JsonValue): Promise<BusEvent>;
}
