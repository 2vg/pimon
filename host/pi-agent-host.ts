// The agent host over the Pi SDK: one Pi AgentSession per agent, with the agent tree (parent,
// metadata, archive), pending permission requests and their answers, send with
// steer/queue/interrupt, timelines, turn slots, a durable hook journal and crash recovery.
// Permission requests come from Pi's `tool_call` hook, so every tool call can reach
// `agent.permission.before`. Plugins never see this class: they get `createAgentApi(host)` (the
// SDK's `AgentApi`) and lifecycle hooks (sdk/plugin.ts).

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "@earendil-works/pi-ai/compat";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  type ExtensionAPI,
  formatSkillsForPrompt,
  type ExtensionFactory,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  AGENT_MODES,
  type AgentApi,
  type AgentEvent,
  type AgentInfo,
  type AgentToolDefinition,
  type CompactionSummary,
  type ContextUsageInfo,
  type CreateAgentInput,
  type HookAgent,
  type ImageAttachment,
  type MessageUsage,
  type ModeId,
  type OpenRequest,
  type PermissionDecision,
  type PermissionResponse,
  type SendOptions as SdkSendOptions,
  SYSTEM_PROMPT_BASES,
  type SystemPromptBase,
  type ThinkingLevel,
  type TimelineEntry,
  type TurnOutcome,
  type UpdateAgentInput,
} from "../sdk/plugin.ts";
import { checkMcpServers, mcpExtension, type McpServers } from "./mcp-servers.ts";
import { AGENT_ENV, HOME_ENV, prepareRegistry, RUN_ENV, sweepLeftovers, tagCommand } from "./process-sweep.ts";
import {
  guardedFileTools,
  isInside,
  type Json,
  type PermissionRequest,
  permissionRequestOf,
  protectedTarget,
  READ_ONLY_BUILTINS,
  timelineToolItem,
} from "./tool-requests.ts";

const LOG_LIMIT = 5_000;
const TIMELINE_LIMIT = 200;
const SAVE_DELAY_MS = 50;
/** After a failed background save. */
const SAVE_RETRY_MS = 1000;
/** How long `delete` waits for an aborted run to settle before removing its session file. */
const DELETE_DRAIN_MS = 2_000;
/** Pi's built-in tool names: a plugin tool by one of these would replace the guarded builtin. */
const BUILTIN_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "bash", "grep", "find", "ls", "powershell"]);
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a long-running host drops archived agents past the retention. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** setTimeout's largest delay; a longer one fires after 1ms. */
const MAX_TIMER_MS = 2_147_483_647;

export type { ModeId, ThinkingLevel };

export interface AgentRecord {
  id: string;
  provider: string;
  model: string | null;
  cwd: string;
  workspaceId: string | null;
  parentId: string | null;
  status: "initializing" | "running" | "idle" | "closed";
  title: string | null;
  background?: boolean;
  labels: Record<string, string>;
  metadata: Json;
  pendingPermissions: PermissionRequest[];
  archivedAt: string | null;
  activeTurn: { turnId: string; startedAt: string } | null;
  currentModeId: string | null;
  /**
   * Messages sent but not yet seen in the transcript (Pi keeps steer/follow-up queues in memory).
   * Written before delivery, dropped once the message shows up; re-sent after a crash.
   */
  outbox?: Array<{ id: string; text: string; images?: ImageAttachment[] }>;
  /** The creator's thinking level; applied when it names a Pi level. */
  thinkingOptionId: string | null;
  options: Json | null;
  /** Session settings the creator chose (`CreateAgentInput`), kept across restarts. */
  systemPrompt?: { mode: "replace" | "append"; text: string };
  systemPromptBase?: SystemPromptBase;
  compaction?: boolean;
  gateReads?: boolean;
  /** Built-in tools this agent does not get (`CreateAgentInput.disabledTools`). */
  disabledTools?: string[];
  /** Skill directories loaded for this agent's Pi session (`CreateAgentInput.skillPaths`). */
  skillPaths?: string[];
  createdAt: string;
  updatedAt: string;
  sessionFile: string | null;
}

type Hook = (payload: any) => unknown;

interface Live {
  session: AgentSession;
  unsubscribe: () => void;
  /** Answers for this agent's pending requests, by request id. */
  waiting: Map<string, (response: Json) => void>;
  /** Extensions bound (declared MCP servers): they get `session_shutdown` before the dispose. */
  bound?: boolean;
}

/** Ends a bound session's extension lifecycle (closes its MCP connections), then disposes it. */
async function disposeSession(session: AgentSession, bound: boolean): Promise<void> {
  if (bound) {
    // Bounded: a stuck server must not hang reload, archive, delete or shutdown.
    const shutdown = Promise.resolve(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })).catch(() => undefined);
    const timer = new AbortController();
    try {
      await Promise.race([shutdown, delay(5_000, undefined, { ref: false, signal: timer.signal }).catch(() => undefined)]);
    } finally {
      timer.abort();
    }
  }
  session.dispose();
}

interface Waiter {
  resolve: () => void;
}

/** Minimal, harness-neutral default system prompt (omits Pi's verbose `<docs>`/`<tools>` boilerplate). */
export const DEFAULT_MINIMAL_SYSTEM_PROMPT =
  "You are a helpful coding assistant. Use the available tools to inspect files, run commands, and make accurate changes. Be concise and show file paths clearly when working with files.";

function isPromptBase(value: unknown): value is SystemPromptBase {
  return (SYSTEM_PROMPT_BASES as readonly unknown[]).includes(value);
}

/**
 * `<skills>` for a `replace` prompt, which skips Pi's sections: the session's skills, with Pi's own
 * rule for the tool that reads them (none without `read`/`bash`). Empty when there are none.
 */
function replaceModeSkills(options: {
  selectedTools: string[];
  hiddenTools: string[];
  skills: Parameters<typeof formatSkillsForPrompt>[0];
}): string {
  const declared = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
  const readers = ["read", "bash"] as const;
  const reader =
    readers.find((tool) => declared.includes(tool)) ??
    (readers.some((tool) => options.selectedTools.includes(tool)) ? "indirect" : undefined);
  const text = reader && options.skills.length > 0 ? formatSkillsForPrompt(options.skills, reader).trim() : "";
  return text ? `<skills>\n${text}\n</skills>` : "";
}

export interface PiAgentHostOptions {
  dataDir: string;
  modelRuntime: ModelRuntime;
  /** `<piProvider>/<modelId>` (the part after `pi/`) to a Pi model. */
  resolveModel(providerModel: string): Model<string>;
  /**
   * Base system prompt for agents without a `replace` prompt. Default: `DEFAULT_MINIMAL_SYSTEM_PROMPT`
   * (omits Pi's verbose `<docs>`/`<tools>` boilerplate while keeping `<skills>`, `<cwd>`, and
   * plugin `appendSystemPrompt`); also sent (then stripped before the request) for the `none` and
   * `provider` bases. `"pi"` is the legacy alias for `defaultSystemPromptBase: "pi"`.
   */
  defaultSystemPrompt?: string;
  /** Prompt base for agents without their own `systemPromptBase`. Default `minimal` (`pi` for `defaultSystemPrompt: "pi"`). */
  defaultSystemPromptBase?: SystemPromptBase;
  /**
   * Pi settings for every session (e.g. `{ compaction: { enabled: true, ... } }`). Default:
   * compaction off.
   */
  settings?: Record<string, unknown>;
  /** Per-agent overrides on top of `settings`, read whenever the agent's session opens. */
  settingsFor?: (agent: AgentRecord) => Record<string, unknown> | undefined;
  /** Thinking level for every session; Pi's default (medium) when unset. */
  thinkingLevel?: ThinkingLevel;
  /**
   * Agents whose reads (read / grep / find / ls) also go to `agent.permission.before`, so a guard
   * can keep them out of other agents' files. `undefined` (or no function): on for delegated agents
   * (ones with a parent), off for top-level ones.
   */
  gateReadsFor?: (agent: AgentRecord) => boolean | undefined;
  /**
   * Directories no file tool may touch, in any mode (`full` too): the daemon home with its token,
   * auth and every agent's sessions. Default: `dataDir`.
   */
  protectedDirs?: string[];
  /** Places inside `protectedDirs` agents do work in (plugin data); plugins add more at start. */
  protectedExceptions?: string[];
  /**
   * Fail-fast cap on delegated agents (ones with a parent) that are not archived: creating one more
   * throws, so the delegating tool reports it at once instead of queueing (the improvement plan's
   * choice). Unset: no cap.
   */
  maxActiveChildren?: number;
  /**
   * Cap on turns running at once. Further turns wait their turn. A turn blocked on
   * a permission request gives its slot up until answered, so a full cap never keeps a boss from
   * running the turn that answers. Unset: no cap.
   */
  maxRunningTurns?: number;
  /** Close a session idle this long (no run, no pending request); it reopens on the next send. 0: never. */
  idleCloseMs?: number;
  /**
   * A turn the daemon died in: `fail` ends it as failed, with
   * what it was waiting on; `resume` sends the agent a message to pick up where it stopped, so a
   * tool call that waited on approval asks again.
   */
  onInterrupted?: "fail" | "resume";
  /**
   * Archived agents kept on disk; `pruneArchived()` drops the oldest past this many. Default 500;
   * 0 or Infinity: no cap.
   */
  maxArchivedAgents?: number;
  /** Archived agents older than this are dropped by `pruneArchived()`. Default 30 days; 0: kept forever. */
  archivedRetentionMs?: number;
  /** A permission request unanswered this long is denied (`reason: "timeout"`). Default 0: waits forever. */
  permissionTimeoutMs?: number;
}

const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Hooks delivered at least once: kept on disk until every handler succeeded, re-fired after a crash
 * (or a handler error) with `{ deliveryId, redelivered }` added to the payload.
 */
const DURABLE_HOOKS: ReadonlySet<string> = new Set(["agent.turn.after", "agent.archive.after"]);
/** Deliveries of one durable hook before it is dropped (a handler that always throws). */
const MAX_DELIVERIES = 5;

interface JournalEntry {
  id: string;
  name: string;
  payload: unknown;
  /** Deliveries started so far (absent in journals written before it existed: 1). */
  attempts?: number;
}

interface Interrupted {
  id: string;
  turnId: string | null;
  waitingOn: string[];
}

function now(): string {
  return new Date().toISOString();
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** A caller's mistake (bad input, not a host failure): the HTTP API answers it with 400. */
export class AgentInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentInputError";
  }
}

/** A change the agent's current state does not allow (e.g. while a turn runs): the HTTP API answers 409. */
export class AgentConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentConflictError";
  }
}

/** Sanitized `mcpServers`, or an `AgentInputError`. */
function mcpServersOf(value: unknown): McpServers {
  const checked = checkMcpServers(value);
  if (typeof checked === "string") throw new AgentInputError(checked);
  return checked;
}

/** An absolute path to an existing directory, or an `AgentInputError`. */
function checkCwd(cwd: string): void {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new AgentInputError(`cwd must be an absolute path: ${JSON.stringify(cwd)}`);
  let dir = false;
  try {
    dir = statSync(cwd).isDirectory();
  } catch {
    // Missing or unreadable: reported below.
  }
  if (!dir) throw new AgentInputError(`cwd is not an existing directory: ${cwd}`);
}

/**
 * Pi's auth errors point at its TUI's `/login`, which pimon does not have: the same message with
 * pimon's ways to add credentials instead.
 */
export function authHint(message: string): string {
  if (!/\/login\b/.test(message)) return message;
  const head = message.split(/\s*(?:Use \/login|Run '\/login)/)[0]!.trim();
  return `${head} Set the provider's API key in the daemon's environment (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY) or store credentials in $PIMON_HOME/auth.json, then restart the daemon and send again.`;
}

export class PiAgentHost {
  readonly agents = new Map<string, AgentRecord>();
  readonly modelRuntime: ModelRuntime;
  private readonly live = new Map<string, Live>();
  /** Sessions being opened: concurrent sends, reloads and compactions share one open. */
  private readonly opening = new Map<string, Promise<Live>>();
  /** Set at shutdown: durable hooks are journaled but not delivered; the next start delivers them. */
  private hooksHeld = false;
  /** Working directory of each open Pi session, keyed by Pi `sessionId`. */
  private readonly sessionCwds = new Map<string, string>();
  private readonly sessionPromptBases = new Map<string, SystemPromptBase>();
  private readonly timelines = new Map<string, TimelineEntry[]>();
  private readonly eventListeners = new Set<(event: AgentEvent) => void>();
  private readonly hooks = new Map<string, Hook[]>();
  /** Tools passed to `createAgent`, for this process's lifetime. */
  private readonly extraTools = new Map<string, AgentToolDefinition[]>();
  /** Pi extensions passed to `createAgent`, for this process's lifetime. */
  private readonly extraExtensions = new Map<string, ExtensionFactory[]>();
  /** Declared MCP servers (`CreateAgentInput.mcpServers`): memory only, they may hold tokens. */
  private readonly mcpServers = new Map<string, McpServers>();
  private readonly workspaces = new Map<string, string>();
  /** Hook deliveries in progress. */
  private readonly inflight = new Set<Promise<unknown>>();
  /** Agent runs in progress (a run blocked on approval may last indefinitely). */
  private readonly runs = new Set<Promise<unknown>>();
  private readonly idleWaiters = new Map<string, Waiter[]>();
  private nextId = 1;
  private nextTurn = 1;
  private nextRequest = 1;
  private readonly signal = new AbortController().signal;
  readonly log: string[] = [];
  private readonly logListeners = new Set<(line: string) => void>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private journal: JournalEntry[] = [];
  private nextJournal = 1;
  private interrupted: Interrupted[] = [];
  private readonly lastActive = new Map<string, number>();
  private idleSweep: ReturnType<typeof setInterval> | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private readonly slots: Semaphore | null;
  /** Agents holding a turn slot. */
  private readonly holding = new Set<string>();
  private readonly sendLocks = new Map<string, Promise<unknown>>();
  /** Each agent's run in progress (until its prompt settles). */
  private readonly activeRuns = new Map<string, Promise<unknown>>();
  /** Messages for agents waiting on a slot; they start as one prompt when it comes. */
  private readonly slotQueue = new Map<string, Array<{ text: string; images?: ImageAttachment[] }>>();
  /** The turn id a dispatched prompt's `agent_start` takes, so `send` can return it beforehand. */
  private readonly reservedTurns = new Map<string, string>();
  /** Tags on every tool process this host starts, to find leftovers of an earlier run. */
  readonly homeId: string;
  readonly runId = randomUUID();
  /** Where tool commands record their pids on platforms without readable environments. */
  private readonly registryDir: string;
  private readonly protectedDirs: string[];
  private readonly protectedExceptions: string[];

  private readonly options: PiAgentHostOptions;

  constructor(options: PiAgentHostOptions) {
    this.options = options;
    this.modelRuntime = options.modelRuntime;
    mkdirSync(path.join(options.dataDir, "sessions"), { recursive: true });
    this.homeId = createHash("sha1").update(path.resolve(options.dataDir)).digest("hex").slice(0, 16);
    this.slots = options.maxRunningTurns ? new Semaphore(options.maxRunningTurns) : null;
    this.registryDir = path.join(options.dataDir, "tool-pids");
    prepareRegistry(this.registryDir);
    this.protectedDirs = options.protectedDirs ?? [options.dataDir];
    this.protectedExceptions = [...(options.protectedExceptions ?? [])];
    this.load();
    const idle = options.idleCloseMs ?? 0;
    if (idle > 0) {
      this.idleSweep = setInterval(() => void this.closeIdle(), Math.min(60_000, Math.max(50, idle / 4)));
      this.idleSweep.unref?.();
    }
    this.pruneTimer = setInterval(() => {
      try {
        this.pruneArchived();
      } catch (error) {
        this.note(`prune failed: ${errorText(error)}`);
      }
    }, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  /** One line of the host's event log (kept bounded) to every listener. */
  private note(line: string): void {
    this.log.push(line);
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    for (const listener of this.logListeners) {
      // A broken log reader (a closed SSE stream) must never break the host path that logs.
      try {
        listener(line);
      } catch {}
    }
  }

  onLog(listener: (line: string) => void): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  // ---------------------------------------------------------------- hooks and agent events

  /** Registers a lifecycle hook (sdk `HookMap`); returns its removal. */
  addHook(name: string, handler: Hook): () => void {
    this.hooks.set(name, [...(this.hooks.get(name) ?? []), handler]);
    return () => this.hooks.set(name, (this.hooks.get(name) ?? []).filter((h) => h !== handler));
  }

  /** Live agent events (status, turns, permissions, timeline, text deltas). */
  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (error) {
        this.note(`agent event listener failed: ${errorText(error)}`);
      }
    }
  }

  private setStatus(record: AgentRecord, status: AgentRecord["status"]): void {
    // Deleted: a late run or slot wait must not report on it after `deleted`.
    if (record.status === status || this.agents.get(record.id) !== record) return;
    record.status = status;
    this.markDirty(record.id);
    this.emit({ type: "status", agentId: record.id, status });
  }

  /** Lifecycle hooks are not waited for; tracked so tests and shutdown can settle them. */
  private fire(name: string, payload: unknown, redelivery?: JournalEntry): void {
    let entry: JournalEntry | undefined;
    let delivered = payload;
    if (DURABLE_HOOKS.has(name)) {
      entry = redelivery ?? { id: `hook-${this.nextJournal++}`, name, payload, attempts: 0 };
      if (this.hooksHeld) {
        // Plugins are stopping: nobody may be left to handle it. Kept for the next start, with no
        // delivery attempt used up (it will not arrive marked `redelivered`).
        if (!redelivery) this.journal.push(entry);
        this.indexDirty = true;
        this.flush();
        return;
      }
      entry.attempts = (entry.attempts ?? 1) + 1;
      if (!redelivery) this.journal.push(entry);
      this.indexDirty = true;
      // On disk before any handler runs: a crash from here on re-delivers it.
      this.flush();
      delivered = { ...(payload as object), deliveryId: entry.id, redelivered: entry.attempts > 1 };
    }
    const runs = (this.hooks.get(name) ?? []).map((handler) => {
      const run = Promise.resolve()
        .then(() => handler(delivered))
        .then(
          () => true,
          (error) => {
            this.note(`hook ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
            return false;
          },
        );
      this.inflight.add(run);
      void run.finally(() => this.inflight.delete(run));
      return run;
    });
    if (entry) {
      const settled = entry;
      const done = Promise.all(runs).then((results) => {
        // A handler failed: keep the entry, so the next start delivers it again (at least once).
        if (results.every(Boolean) || settled.attempts! >= MAX_DELIVERIES) {
          if (!results.every(Boolean)) this.note(`hook ${name} (${settled.id}) dropped after ${settled.attempts} deliveries`);
          this.journal = this.journal.filter((e) => e.id !== settled.id);
          this.indexDirty = true;
        }
        this.save();
      });
      this.inflight.add(done);
      void done.finally(() => this.inflight.delete(done));
    }
  }

  /** From now on durable hooks wait on disk for the next start (call before plugins stop). */
  holdHooks(): void {
    this.hooksHeld = true;
  }

  /**
   * After a crash, once the plugins' hooks are registered: re-deliver lifecycle hooks that had not
   * settled, then end (or resume) the turns the daemon died in. Call once, after plugins start.
   */
  async recover(): Promise<{ redelivered: number; interrupted: string[]; killedGroups: number; resentMessages: number }> {
    // First: commands an earlier run left running would race a resumed turn.
    let killed: number[] = [];
    try {
      const swept = await sweepLeftovers(this.homeId, this.runId, this.registryDir);
      if (swept === null) this.note("recover: could not list processes; leftover tool processes are swept at the next start");
      else {
        killed = swept.ended;
        for (const p of swept.stale) this.note(`recover: ended leftover tool process ${p.pid} (group ${p.pgid}, agent ${p.agent ?? "?"})`);
      }
    } catch (error) {
      this.note(`recover: could not sweep leftover tool processes: ${errorText(error)}`);
    }
    const pending = [...this.journal];
    let redelivered = 0;
    for (const entry of pending) {
      // Already delivered as often as allowed: a handler that crashes the daemon must not crash-loop it.
      if ((entry.attempts ?? 1) >= MAX_DELIVERIES) {
        this.note(`recover: hook ${entry.name} (${entry.id}) dropped after ${entry.attempts} deliveries`);
        this.journal = this.journal.filter((e) => e.id !== entry.id);
        this.indexDirty = true;
        this.save();
        continue;
      }
      this.note(`recover: re-delivering ${entry.name} (${entry.id})`);
      this.fire(entry.name, entry.payload, entry);
      redelivered += 1;
    }
    // One agent that cannot recover (unknown model, broken session) must not stop the others.
    // Each turn stays in the index until it is dealt with, so a crash during recovery leaves the
    // rest for the next start.
    const interrupted = [...this.interrupted];
    const handled = (turn: Interrupted) => {
      this.interrupted = this.interrupted.filter((t) => t !== turn);
      this.indexDirty = true;
    };
    const resume = (this.options.onInterrupted ?? "fail") === "resume";
    /** Agents that could not be opened to resume: their outbox waits for the next start. */
    const broken = new Set<string>();
    for (const turn of interrupted) {
      const record = this.agents.get(turn.id);
      if (!record || record.archivedAt) {
        handled(turn);
        this.flush();
        continue;
      }
      const waiting = turn.waitingOn.length > 0 ? ` It was waiting on approval for: ${turn.waitingOn.join("; ")}.` : "";
      const fail = (why: string) => {
        this.note(`recover: ${turn.id} ${turn.turnId} failed (${why})`);
        // Off the list in the same index write that journals the hook (`fire` flushes).
        handled(turn);
        this.fire("agent.turn.after", {
          agent: this.hookAgent(record),
          turnId: turn.turnId,
          outcome: { kind: "failed", error: { message: `The daemon stopped during this turn.${waiting}` } },
        });
      };
      if (!resume) {
        fail("daemon stopped");
        continue;
      }
      try {
        this.note(`recover: resuming ${turn.id}`);
        // Not kept in the outbox: if it fails, the turn ends as failed below; if the daemon dies
        // before it lands, the turn is still open and the next start resumes it again.
        await this.send(
          turn.id,
          `[Host] The daemon restarted while your last turn was running.${waiting} Check what was already done, then continue the task; repeat a tool call if it did not complete.`,
          { activeTurnBehavior: "steer", redelivery: true },
        );
        handled(turn);
        this.flush();
      } catch (error) {
        this.note(`recover: could not recover ${turn.id}: ${errorText(error)}`);
        broken.add(turn.id);
        // A parent waiting on this turn must hear that it ended.
        fail("could not resume");
      }
    }
    // Messages a crash caught between send and transcript: deliver them now, in order.
    let resent = 0;
    for (const record of this.agents.values()) {
      if (record.archivedAt || !record.outbox?.length) continue;
      if (broken.has(record.id)) {
        this.note(`recover: not re-sending to ${record.id}: it could not be opened`);
        continue;
      }
      try {
        for (const entry of [...record.outbox]) {
          this.note(`recover: re-sending ${entry.id} to ${record.id}`);
          await this.send(record.id, entry.text, { activeTurnBehavior: "queue", redelivery: true, ...(entry.images ? { images: entry.images } : {}) });
          resent += 1;
        }
      } catch (error) {
        // The rest stay in the outbox for the next start.
        this.note(`recover: could not re-send to ${record.id}: ${errorText(error)}`);
      }
    }
    return {
      redelivered,
      interrupted: interrupted.map((t) => t.id),
      killedGroups: killed.length,
      resentMessages: resent,
    };
  }

  /** Waits until no hook, tool or turn work started by the host is still running. */
  /**
   * Waits until no hook is being delivered and every running agent is either done or blocked on a
   * permission request (which only an answer moves on).
   */
  async settle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const quiet = () =>
      this.inflight.size === 0 &&
      [...this.agents.values()].every((a) => a.archivedAt || a.status !== "running" || a.pendingPermissions.length > 0);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (quiet()) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (quiet()) return;
      }
    }
    throw new Error("host did not settle");
  }

  /**
   * Adds places inside `protectedDirs` agents may use (absolute; plugins' declared directories).
   * Returns a disposer that removes exactly those entries (used on plugin unload / hot reload).
   */
  addProtectedExceptions(dirs: string[]): () => void {
    const added = [...dirs];
    this.protectedExceptions.push(...added);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      for (const dir of added) {
        const idx = this.protectedExceptions.lastIndexOf(dir);
        if (idx >= 0) this.protectedExceptions.splice(idx, 1);
      }
    };
  }

  hookAgent(record: AgentRecord): HookAgent {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      parentId: record.parentId,
      provider: record.provider,
      model: record.model,
      cwd: record.cwd,
      title: record.title,
      background: Boolean(record.background),
      labels: structuredClone(record.labels),
      metadata: structuredClone(record.metadata),
    };
  }

  /** A copy of the record, as plugins see it. */
  info(id: string): AgentInfo | null {
    const r = this.agents.get(id);
    if (!r) return null;
    return structuredClone({
      id: r.id,
      provider: r.provider,
      model: r.model,
      cwd: r.cwd,
      workspaceId: r.workspaceId,
      parentId: r.parentId,
      status: r.status,
      title: r.title,
      background: Boolean(r.background),
      labels: r.labels,
      metadata: r.metadata,
      pendingPermissions: r.pendingPermissions,
      archivedAt: r.archivedAt,
      activeTurn: r.activeTurn,
      currentModeId: r.currentModeId,
      thinkingLevel: r.thinkingOptionId,
      sessionFile: r.sessionFile,
      options: r.options,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    });
  }

  list(options: { includeArchived?: boolean } = {}): AgentInfo[] {
    return [...this.agents.values()]
      .filter((agent) => options.includeArchived || !agent.archivedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((agent) => this.info(agent.id)!);
  }

  workspaceOf(cwd: string): string {
    const id = `ws-${createHash("sha1").update(cwd).digest("hex").slice(0, 8)}`;
    if (this.workspaces.get(id) !== cwd) {
      this.workspaces.set(id, cwd);
      this.indexDirty = true;
    }
    return id;
  }

  async setMetadata(id: string, patch: Json): Promise<void> {
    const agent = this.require(id);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete agent.metadata[key];
      // A copy: the caller changing its object later must not change the record.
      else agent.metadata[key] = structuredClone(value);
    }
    agent.updatedAt = now();
    this.markDirty(id);
    this.flush();
  }

  /**
   * The close runs in line with the agent's sends: one landing mid-close would open a second session.
   * The reopen does not: `open` is single-flight, and holding the line across a slow
   * `agent.open.before` hook would make a delete wait behind it.
   */
  async reload(id: string): Promise<void> {
    const agent = await this.inOrder(id, async () => {
      const record = this.require(id);
      if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
      await this.close(id, false);
      return record;
    });
    await this.open(agent, "refresh");
  }

  /** Updates mutable agent settings; reloads the live session when structural fields change. */
  async updateAgent(id: string, patch: UpdateAgentInput): Promise<AgentInfo> {
    const record = this.require(id);
    if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
    const resolvedModel = patch.model !== undefined ? this.options.resolveModel(patch.model) : undefined;
    if (patch.disabledTools !== undefined && (!Array.isArray(patch.disabledTools) || patch.disabledTools.some((t) => typeof t !== "string"))) {
      throw new Error("disabledTools must be a list of tool names");
    }
    if (patch.skillPaths !== undefined && (!Array.isArray(patch.skillPaths) || patch.skillPaths.some((p) => typeof p !== "string"))) {
      throw new Error("skillPaths must be a list of paths");
    }
    if (patch.systemPromptBase != null && !isPromptBase(patch.systemPromptBase)) {
      throw new AgentInputError(`systemPromptBase must be one of ${SYSTEM_PROMPT_BASES.join(", ")}`);
    }
    if (
      patch.labels !== undefined &&
      (!patch.labels || typeof patch.labels !== "object" || Array.isArray(patch.labels) ||
        Object.values(patch.labels).some((v) => v !== null && typeof v !== "string"))
    ) {
      throw new Error("labels must map names to strings (null deletes)");
    }
    const live = this.live.get(id);
    const cwdChanged = patch.cwd !== undefined && patch.cwd !== record.cwd;
    if (cwdChanged) checkCwd(patch.cwd!);
    if (cwdChanged && (live?.session.isStreaming || record.status === "running")) {
      throw new Error("Cannot change cwd while a turn is running");
    }
    const nextMcp = patch.mcpServers === undefined ? undefined : patch.mcpServers === null ? {} : mcpServersOf(patch.mcpServers);
    if (nextMcp === undefined || isDeepStrictEqual(nextMcp, this.mcpServers.get(id) ?? {})) {
      // No new servers (the same again are a no-op, also mid-turn): applies at once.
      const needsReload = this.applyPatch(record, patch, cwdChanged);
      // An open still in flight would come up with the old settings: reload it too.
      if (needsReload && (live || this.opening.has(id))) {
        await this.reload(id);
      } else if (live) {
        if (resolvedModel) await live.session.setModel(resolvedModel as never);
        if (patch.thinkingLevel !== undefined && patch.thinkingLevel !== null && THINKING_LEVELS.has(patch.thinkingLevel)) {
          live.session.setThinkingLevel(patch.thinkingLevel as ThinkingLevel);
        }
        if (patch.compaction !== undefined) live.session.setAutoCompactionEnabled(patch.compaction);
      }
    } else {
      // New servers need a reopen, which would cut a turn: refused at once while one runs (no waiting
      // for it), and checked again in line with the sends, so one queued ahead that started a turn wins.
      // The whole PATCH applies inside the line or not at all, and the servers change only once the old
      // session (or an open still in flight) is closed: no rollback, no session on stale servers.
      const conflict = () => new AgentConflictError("Cannot change mcpServers while a turn is running or waiting for approval");
      if (this.busy(id)) throw conflict();
      const reopen = await this.inOrder(id, async () => {
        if (this.require(id).archivedAt) throw new Error(`Agent ${id} is archived`);
        if (this.busy(id)) throw conflict();
        const wasOpen = Boolean(this.live.get(id) || this.opening.has(id));
        if (wasOpen) await this.close(id, false);
        this.applyPatch(record, patch, cwdChanged, nextMcp);
        return wasOpen;
      });
      // Outside the line, like `reload`: a slow `agent.open.before` hook must not hold up a delete.
      if (reopen) await this.open(record, "refresh");
    }
    this.emit({ type: "updated", agentId: id });
    return this.info(id)!;
  }

  /** Writes a validated PATCH into the record (and the agent's servers); true when an open session must reload. */
  private applyPatch(record: AgentRecord, patch: UpdateAgentInput, cwdChanged: boolean, mcp?: McpServers): boolean {
    let needsReload = false;
    if (patch.model !== undefined) record.model = patch.model;
    if (patch.thinkingLevel !== undefined) record.thinkingOptionId = patch.thinkingLevel;
    if (patch.modeId !== undefined) record.currentModeId = patch.modeId;
    if (patch.title !== undefined) record.title = patch.title;
    if (patch.gateReads !== undefined) record.gateReads = patch.gateReads;
    if (patch.compaction !== undefined) record.compaction = patch.compaction;
    for (const [key, value] of Object.entries(patch.labels ?? {})) {
      if (value === null) delete record.labels[key];
      else record.labels[key] = value;
    }
    if (cwdChanged) {
      record.cwd = patch.cwd!;
      record.workspaceId = this.workspaceOf(patch.cwd!);
      needsReload = true;
    }
    if (patch.disabledTools !== undefined) {
      if (patch.disabledTools.length) record.disabledTools = [...patch.disabledTools];
      else delete record.disabledTools;
      needsReload = true;
    }
    if (patch.skillPaths !== undefined) {
      if (patch.skillPaths.length) record.skillPaths = [...patch.skillPaths];
      else delete record.skillPaths;
      needsReload = true;
    }
    if (patch.systemPrompt !== undefined) {
      if (patch.systemPrompt === null) delete record.systemPrompt;
      else record.systemPrompt = { mode: patch.systemPrompt.mode, text: String(patch.systemPrompt.text) };
      needsReload = true;
    }
    if (patch.systemPromptBase !== undefined && (patch.systemPromptBase ?? undefined) !== record.systemPromptBase) {
      if (patch.systemPromptBase === null) delete record.systemPromptBase;
      else record.systemPromptBase = patch.systemPromptBase;
      needsReload = true;
    }
    if (mcp) {
      if (Object.keys(mcp).length) this.mcpServers.set(record.id, mcp);
      else this.mcpServers.delete(record.id);
      needsReload = true;
    }
    record.updatedAt = now();
    this.markDirty(record.id);
    this.flush();
    return needsReload;
  }

  /** Manually compacts the session context. */
  async compact(id: string, instructions?: string): Promise<CompactionSummary> {
    const record = this.require(id);
    if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
    this.lastActive.set(id, Date.now());
    const live = this.live.get(id) ?? (await this.open(record, "resume"));
    const result = await live.session.compact(instructions);
    return { summary: result.summary, tokensBefore: result.tokensBefore };
  }

  /** Clears the session history and starts fresh on the next turn. */
  reset(id: string): Promise<void> {
    return this.inOrder(id, () => this.resetNow(id));
  }

  private async resetNow(id: string): Promise<void> {
    const record = this.require(id);
    if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
    await this.close(id, false);
    const sessions = path.join(this.options.dataDir, "sessions");
    if (
      record.sessionFile &&
      isInside(record.sessionFile, sessions) &&
      ![...this.agents.values()].some((a) => a !== record && a.sessionFile === record.sessionFile)
    ) {
      rmSync(record.sessionFile, { force: true });
    }
    record.sessionFile = null;
    record.outbox = [];
    record.activeTurn = null;
    this.timelines.delete(id);
    this.slotQueue.delete(id);
    this.reservedTurns.delete(id);
    this.setStatus(record, "idle");
    record.updatedAt = now();
    this.markDirty(id);
    this.flush();
    this.emit({ type: "updated", agentId: id });
  }

  /** Stops the agent's running turn, if any; the session stays open. */
  async abort(id: string): Promise<void> {
    const live = this.live.get(this.require(id).id);
    if (live?.session.isStreaming) await live.session.abort();
  }

  /** The entries of the agent's latest turn. */
  timeline(id: string): TimelineEntry[] {
    return structuredClone(this.tailTurn(id));
  }

  // ---------------------------------------------------------------- agents

  /** An ordinary chat the user opens (`POST /agents`). */
  async createChat(input: {
    cwd: string;
    model: string;
    title?: string | null;
    modeId?: ModeId;
    prompt?: string;
    thinkingLevel?: string;
    systemPrompt?: CreateAgentInput["systemPrompt"];
    systemPromptBase?: SystemPromptBase;
    metadata?: Json;
    labels?: Record<string, string>;
    disabledTools?: string[];
    skillPaths?: string[];
    compaction?: boolean;
    gateReads?: boolean;
  }): Promise<AgentInfo> {
    return this.createAgent({
      model: input.model,
      modeId: input.modeId ?? "default",
      cwd: input.cwd,
      workspaceId: this.workspaceOf(input.cwd),
      title: input.title ?? null,
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.systemPromptBase !== undefined ? { systemPromptBase: input.systemPromptBase } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(input.labels !== undefined ? { labels: input.labels } : {}),
      ...(input.disabledTools !== undefined ? { disabledTools: input.disabledTools } : {}),
      ...(input.skillPaths !== undefined ? { skillPaths: input.skillPaths } : {}),
      ...(input.compaction !== undefined ? { compaction: input.compaction } : {}),
      ...(input.gateReads !== undefined ? { gateReads: input.gateReads } : {}),
    });
  }

  async createAgent(input: CreateAgentInput): Promise<AgentInfo> {
    if (typeof input.model !== "string" || !input.model) throw new AgentInputError("No model for the new agent");
    const cwd = input.cwd ?? (input.workspaceId ? this.workspaces.get(input.workspaceId) : undefined);
    if (!cwd) throw new AgentInputError("No cwd for the new agent");
    checkCwd(cwd);
    // An empty parent id is no parent (it would otherwise dodge the delegated-agent cap and gating).
    const parent = typeof input.parentId === "string" && input.parentId ? input.parentId : undefined;
    const disabledTools = input.disabledTools;
    if (disabledTools !== undefined && (!Array.isArray(disabledTools) || disabledTools.some((t) => typeof t !== "string"))) {
      throw new AgentInputError("disabledTools must be a list of tool names");
    }
    const skillPaths = input.skillPaths;
    if (skillPaths !== undefined && (!Array.isArray(skillPaths) || skillPaths.some((p) => typeof p !== "string"))) {
      throw new AgentInputError("skillPaths must be a list of paths");
    }
    if (input.systemPromptBase !== undefined && !isPromptBase(input.systemPromptBase)) {
      throw new AgentInputError(`systemPromptBase must be one of ${SYSTEM_PROMPT_BASES.join(", ")}`);
    }
    const mcpServers = input.mcpServers === undefined ? undefined : mcpServersOf(input.mcpServers);
    const cap = this.options.maxActiveChildren;
    if (parent && cap !== undefined) {
      const active = [...this.agents.values()].filter((a) => !a.archivedAt && a.parentId).length;
      if (active >= cap) {
        this.note(`create refused: ${active} delegated agents active (cap ${cap})`);
        throw new Error(
          `Concurrency limit: ${active} delegated agents are active (limit ${cap}). Archive finished ones or wait for them before delegating more.`,
        );
      }
    }
    const id = `agent-${this.nextId++}`;
    this.indexDirty = true;
    const record: AgentRecord = {
      id,
      provider: "pi",
      model: input.model,
      cwd,
      workspaceId: input.workspaceId ?? this.workspaceOf(cwd),
      parentId: parent ?? null,
      status: "initializing",
      title: input.title ?? null,
      ...(input.background ? { background: true } : {}),
      labels: structuredClone(input.labels ?? {}),
      metadata: structuredClone(input.metadata ?? {}),
      pendingPermissions: [],
      archivedAt: null,
      activeTurn: null,
      currentModeId: input.modeId ?? "default",
      thinkingOptionId: input.thinkingLevel ?? null,
      options: input.options ? structuredClone(input.options) : null,
      ...(input.systemPrompt ? { systemPrompt: { mode: input.systemPrompt.mode, text: String(input.systemPrompt.text) } } : {}),
      ...(input.systemPromptBase ? { systemPromptBase: input.systemPromptBase } : {}),
      ...(input.compaction !== undefined ? { compaction: input.compaction } : {}),
      ...(input.gateReads !== undefined ? { gateReads: input.gateReads } : {}),
      ...(disabledTools?.length ? { disabledTools: [...disabledTools] } : {}),
      ...(skillPaths?.length ? { skillPaths: [...skillPaths] } : {}),
      createdAt: now(),
      updatedAt: now(),
      sessionFile: null,
    };
    this.agents.set(id, record);
    this.markDirty(id);
    if (input.tools?.length) this.extraTools.set(id, [...input.tools]);
    if (input.extensions?.length) this.extraExtensions.set(id, [...input.extensions]);
    if (mcpServers && Object.keys(mcpServers).length) this.mcpServers.set(id, mcpServers);
    // Written at once: an id or a record lost to a crash would be handed out again.
    this.flush();
    try {
      await this.open(record, "create");
    } catch (error) {
      // No zombie: gone from memory and disk (and from the child cap); the id stays used.
      this.agents.delete(id);
      this.extraTools.delete(id);
      this.extraExtensions.delete(id);
      this.mcpServers.delete(id);
      this.dirtyAgents.delete(id);
      rmSync(path.join(this.stateDir, "agents", `${id}.json`), { force: true });
      this.flush();
      this.note(`create ${id} failed: ${errorText(error)}`);
      throw error;
    }
    this.emit({ type: "created", agentId: id });
    this.setStatus(record, "idle");
    this.touch(record);
    this.fire("agent.create.after", { agent: this.hookAgent(record) });
    if (input.prompt) await this.send(id, input.prompt, {});
    return this.info(id)!;
  }

  private require(id: string): AgentRecord {
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Agent ${id} not found`);
    return agent;
  }

  private touch(record: AgentRecord): void {
    // Deleted: a late run end or permission abort must not mark it dirty again.
    if (this.agents.get(record.id) !== record) return;
    record.updatedAt = now();
    this.markDirty(record.id);
    this.save();
  }

  /**
   * Defaults (compaction off), then the host's settings, then the agent's overrides (deep merge),
   * then what its creator chose.
   */
  settingsOf(record: AgentRecord): Record<string, unknown> {
    const merged = deepMerge(deepMerge({ compaction: { enabled: false } }, this.options.settings ?? {}), this.options.settingsFor?.(record) ?? {});
    return record.compaction === undefined ? merged : deepMerge(merged, { compaction: { enabled: record.compaction } });
  }

  /** What an agent's open session runs with (for tests and the API). */
  inspect(id: string): { open: boolean; thinkingLevel?: string; compaction?: boolean } {
    const live = this.live.get(id);
    if (!live) return { open: false };
    return {
      open: true,
      thinkingLevel: live.session.thinkingLevel,
      compaction: live.session.settingsManager.getCompactionEnabled(),
    };
  }

  /** The agent's open session, or one open shared by every caller asking meanwhile. */
  private open(record: AgentRecord, reason: OpenRequest["reason"]): Promise<Live> {
    const live = this.live.get(record.id);
    if (live) return Promise.resolve(live);
    const pending = this.opening.get(record.id);
    if (pending) return pending;
    const opening = this.openNow(record, reason).finally(() => {
      if (this.opening.get(record.id) === opening) this.opening.delete(record.id);
    });
    this.opening.set(record.id, opening);
    return opening;
  }

  /** Opens the agent's Pi session; `agent.open.before` hooks add tools, extensions, skills and system prompt. */
  private async openNow(record: AgentRecord, reason: OpenRequest["reason"]): Promise<Live> {
    const request: OpenRequest = {
      agentId: record.id,
      workspaceId: record.workspaceId,
      provider: record.provider,
      model: record.model,
      cwd: record.cwd,
      reason,
      title: record.title,
      background: Boolean(record.background),
      labels: structuredClone(record.labels),
      metadata: structuredClone(record.metadata),
      appendSystemPrompt: [],
      tools: [...(this.extraTools.get(record.id) ?? [])],
      extensions: [...(this.extraExtensions.get(record.id) ?? [])],
      skillPaths: [...(record.skillPaths ?? [])],
      systemPromptBase:
        record.systemPromptBase ??
        this.options.defaultSystemPromptBase ??
        (this.options.defaultSystemPrompt === "pi" ? "pi" : "minimal"),
    };
    let opened = request;
    for (const handler of this.hooks.get("agent.open.before") ?? []) {
      const next = (await handler({ request: opened })) as OpenRequest | undefined;
      if (next) opened = next;
    }
    // Plugin tools never replace a builtin (it would skip the daemon-home guard and the mode's
    // default decision), and two tools never share a name.
    const names = new Set<string>();
    for (const tool of opened.tools) {
      if (BUILTIN_TOOLS.has(tool.name)) throw new Error(`Tool ${tool.name} for ${record.id} has a built-in tool's name`);
      if (names.has(tool.name)) throw new Error(`Tool ${tool.name} for ${record.id} is defined twice`);
      names.add(tool.name);
    }
    // Only `undefined` falls back: a hook that sets `null` fails validation instead of silently resetting.
    const base = opened.systemPromptBase === undefined ? request.systemPromptBase : opened.systemPromptBase;
    if (!isPromptBase(base)) {
      throw new Error(`systemPromptBase ${String(base)} for ${record.id} is not one of ${SYSTEM_PROMPT_BASES.join(", ")}`);
    }
    const waiting = new Map<string, (response: Json) => void>();
    const skillPaths = [...new Set((opened.skillPaths ?? []).filter(Boolean))];
    const declaredMcp = this.mcpServers.get(record.id);
    const extensions = [...(opened.extensions ?? []), ...(declaredMcp ? [mcpExtension(declaredMcp, this.options.dataDir, (line) => this.note(`agent ${record.id} ${line}`))] : [])];
    const own = record.systemPrompt;
    const appended = [...(own?.mode === "append" ? [own.text] : []), ...(opened.appendSystemPrompt ?? [])].filter(
      (part) => part.length > 0,
    );
    // `pi`: no custom prompt, so Pi builds its stock one. Every other base sends a custom prompt, which
    // drops Pi's `<tools>`/`<rules>`/`<docs>`; `none`/`provider` then strip that preamble per request (bridge).
    const custom = this.options.defaultSystemPrompt;
    const basePrompt = base === "pi" ? undefined : custom && custom !== "pi" ? custom : DEFAULT_MINIMAL_SYSTEM_PROMPT;
    const loader = new DefaultResourceLoader({
      cwd: record.cwd,
      agentDir: path.join(this.options.dataDir, "agent"),
      ...(basePrompt !== undefined ? { systemPrompt: basePrompt } : {}),
      // Pass append blocks via Pi's native `<addendum>` section instead of returning `systemPrompt`
      // from `before_agent_start` (which forces full head projection and bypasses Pi's section-diff
      // prompt caching). Empty `appendSystemPrompt` also prevents loading stray `APPEND_SYSTEM.md`.
      appendSystemPrompt: [],
      ...(own?.mode !== "replace" && appended.length > 0 ? { appendSystemPromptOverride: () => appended } : {}),
      noExtensions: true,
      noSkills: true,
      ...(skillPaths.length > 0 ? { additionalSkillPaths: skillPaths } : {}),
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      // Pimon's bridge runs first so its daemon-home guard and permission gate cannot be bypassed.
      extensionFactories: [(pi: ExtensionAPI) => this.bridge(pi, record, opened, base, waiting), ...extensions],
    } as ConstructorParameters<typeof DefaultResourceLoader>[0]);
    await loader.reload();
    const sessionDir = path.join(this.options.dataDir, "sessions");
    const sessionManager = record.sessionFile && existsSync(record.sessionFile)
      ? SessionManager.open(record.sessionFile, sessionDir, record.cwd)
      : SessionManager.create(record.cwd, sessionDir);
    const settings = this.settingsOf(record);
    const thinking = THINKING_LEVELS.has(record.thinkingOptionId ?? "")
      ? (record.thinkingOptionId as ThinkingLevel)
      : (settings.thinkingLevel as ThinkingLevel | undefined) ?? this.options.thinkingLevel;
    const settingsManager = SettingsManager.inMemory(settings as never);
    const { session } = await createAgentSession({
      cwd: record.cwd,
      agentDir: path.join(this.options.dataDir, "agent"),
      model: this.options.resolveModel(record.model ?? ""),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      modelRuntime: this.options.modelRuntime,
      resourceLoader: loader,
      // Pi's bash, with every command tagged so a later run can find what this one left behind, and
      // Pi's file tools with the daemon home checked again right before each file operation.
      customTools: [
        ...(guardedFileTools(record.cwd, this.protectedDirs, this.protectedExceptions, {
          autoResizeImages: settingsManager.getImageAutoResize(),
        }) as never[]),
        createBashToolDefinition(record.cwd, {
          spawnHook: (context) => ({
            ...context,
            command: tagCommand(context.command, { registryDir: this.registryDir, runId: this.runId, agentId: record.id }),
            env: { ...context.env, [HOME_ENV]: this.homeId, [RUN_ENV]: this.runId, [AGENT_ENV]: record.id },
          }),
        }) as never,
      ],
      ...(record.disabledTools?.length ? { excludeTools: record.disabledTools } : {}),
      sessionManager,
      settingsManager,
    });
    // Pi runs `session_start`/`session_shutdown` only for bound sessions, and its MCP extension connects
    // on `session_start`: bind the sessions with declared servers (others keep their unbound lifecycle).
    const bound = declaredMcp !== undefined;
    if (bound) {
      try {
        await session.bindExtensions({});
      } catch (error) {
        await disposeSession(session, bound);
        throw error;
      }
    }
    // Deleted or archived while the hooks and Pi set up: no zombie session, no events after `deleted`.
    if (this.agents.get(record.id) !== record || record.archivedAt) {
      await disposeSession(session, bound);
      throw new Error(`Agent ${record.id} was ${record.archivedAt ? "archived" : "deleted"} while its session opened`);
    }
    record.sessionFile = session.sessionFile ?? record.sessionFile;
    this.markDirty(record.id);
    const unsubscribe = session.subscribe((event) => this.onEvent(record, event));
    const live: Live = { session, unsubscribe, waiting, ...(bound ? { bound } : {}) };
    this.live.set(record.id, live);
    this.sessionCwds.set(session.sessionId, record.cwd);
    // `replace` owns the whole prompt, so native providers must drop their harness prompt too.
    this.sessionPromptBases.set(session.sessionId, own?.mode === "replace" ? "none" : base);
    this.save();
    return live;
  }

  /** The per-agent Pi extension: plugin tools, the system prompt, and the permission gate. */
  private bridge(
    pi: ExtensionAPI,
    record: AgentRecord,
    opened: { appendSystemPrompt?: string[]; tools: AgentToolDefinition[] },
    base: SystemPromptBase,
    waiting: Map<string, (response: Json) => void>,
  ): void {
    const pluginTools = new Map(opened.tools.map((tool) => [tool.name, tool]));
    for (const tool of opened.tools) {
      pi.registerTool({
        name: tool.name,
        label: tool.title ?? tool.name,
        description: tool.description,
        parameters: z.toJSONSchema(tool.input, { io: "input" }) as never,
        execute: async (_id: string, params: unknown, signal?: AbortSignal) => {
          const input = tool.input.parse(params);
          const result = await tool.execute(input, { agent: this.hookAgent(record), signal: signal ?? this.signal });
          const text = result.text ?? JSON.stringify(result.structuredContent ?? null);
          if (result.isError) throw new Error(text);
          return {
            content: [{ type: "text" as const, text }],
            details: (result.structuredContent ?? {}) as never,
          };
        },
      } as never);
    }
    const own = record.systemPrompt;
    if (own?.mode === "replace") {
      const replaced = [own.text, ...(opened.appendSystemPrompt ?? []).filter((part) => part.length > 0)];
      pi.on("before_agent_start", async (event) => {
        const skills = replaceModeSkills(event.systemPromptOptions);
        return { systemPrompt: [...replaced, ...(skills ? [skills] : [])].join("\n\n") };
      });
    }
    // `replace` returns its own whole prompt from `before_agent_start`: nothing to strip.
    if (own?.mode !== "replace" && (base === "none" || base === "provider")) {
      // Runs on the request-time copy: the transcript keeps the preamble, so section diffs and the
      // cached prefix stay stable while the model never sees it.
      pi.on("context_with_system", (event) => {
        for (const message of event.messages) {
          if (message.role === "system" && message.sections && "preamble" in message.sections) {
            delete message.sections.preamble;
          }
        }
        return { messages: event.messages };
      });
    }
    pi.on("tool_call", async (event, ctx) => {
      const input = (event.input ?? {}) as Json;
      const decideHandlers = this.hooks.get("agent.permission.decide") ?? [];
      const pluginTool = pluginTools.get(event.toolName);
      let defaultDecision: "allow" | "deny" | "ask";
      if (pluginTool) {
        // Plugin tools default to allow in every mode (plan too) and skip the daemon-home check: their
        // path-like arguments name plugin data. `agent.permission.decide` hooks may tighten them.
        if (decideHandlers.length === 0) return undefined;
        defaultDecision = "allow";
      } else {
        // The daemon's own files (token, auth, every agent's sessions) are off limits in every mode.
        // The cwd the tool itself resolves against (`ctx.cwd || cwd` in Pi's tools).
        const cwd = ctx.cwd || record.cwd;
        const secret = protectedTarget(event.toolName, input, cwd, this.protectedDirs, this.protectedExceptions);
        if (secret !== null) {
          this.note(`denied ${record.id} ${event.toolName} ${secret}: daemon home`);
          return { block: true, reason: `Access denied: ${secret} is inside the daemon's own data directory.` };
        }
        const mode = (record.currentModeId ?? "default") as ModeId;
        const read = READ_ONLY_BUILTINS.has(event.toolName);
        defaultDecision =
          mode === "full" ? "allow" : read && !this.gatesReads(record) ? "allow" : !read && mode === "plan" ? "deny" : "ask";
        if (decideHandlers.length === 0) {
          if (defaultDecision === "allow") return undefined;
          if (defaultDecision === "deny") return { block: true, reason: "Plan mode is read-only." };
        }
      }
      const base = permissionRequestOf(`perm-${this.nextRequest++}`, event.toolName, input);
      const request: PermissionRequest = pluginTool
        ? { ...base, title: pluginTool.title ?? base.name, metadata: { ...(base.metadata as object | undefined), source: "plugin" } }
        : base;
      this.indexDirty = true;
      if (decideHandlers.length > 0) {
        let decision: "allow" | "deny" | "ask" = defaultDecision;
        let denyMessage = defaultDecision === "deny" ? "Plan mode is read-only." : "Denied.";
        let forcedAsk = false;
        const agent = this.hookAgent(record);
        for (const handler of decideHandlers) {
          const out = (await handler({ agent, request, defaultDecision: decision })) as PermissionDecision | void | undefined;
          if (!out) continue;
          if (out.decision === "deny") {
            decision = "deny";
            denyMessage = typeof out.message === "string" && out.message ? out.message : "Denied.";
            break;
          }
          if (out.decision === "ask") {
            decision = "ask";
            forcedAsk = true;
          } else if (out.decision === "allow" && !forcedAsk) {
            decision = "allow";
          }
        }
        if (decision === "allow") return undefined;
        if (decision === "deny") return { block: true, reason: denyMessage };
      }
      // Read once: Pi's `ctx.signal` getter throws once the session is disposed (archived meanwhile).
      const signal = ctx.signal;
      // A turn blocked on approval does not hold a slot: the boss may need it to answer.
      const suspended = this.slots !== null && this.holding.delete(record.id);
      if (suspended) this.slots!.release();
      const response = await this.ask(record, request, waiting, signal);
      // Closed (archived, reloaded) or aborted while it waited: whoever did that may hold the slot and
      // be waiting for this run to end, so it must not wait for a slot again.
      const gone = () => signal?.aborted || this.live.get(record.id)?.waiting !== waiting;
      if (gone()) return { block: true, reason: "The turn was stopped." };
      if (suspended) {
        if (!(await this.slots!.acquire(signal))) return { block: true, reason: "The turn was stopped." };
        // Held until the run ends (`afterRun` releases it), also when it was stopped meanwhile.
        this.holding.add(record.id);
        if (gone()) return { block: true, reason: "The turn was stopped." };
      }
      if (response.behavior === "allow") return undefined;
      const message = typeof response.message === "string" ? response.message : "Denied.";
      return { block: true, reason: message };
    });
  }

  /** Whether the agent's reads go through the permission gate (delegated agents by default). */
  private gatesReads(record: AgentRecord): boolean {
    return record.gateReads ?? this.options.gateReadsFor?.(record) ?? Boolean(record.parentId);
  }

  /** Puts a request on the agent, tells the hooks, and waits for an answer (or the turn's abort). */
  private ask(
    record: AgentRecord,
    request: PermissionRequest,
    waiting: Map<string, (response: Json) => void>,
    signal: AbortSignal | undefined,
  ): Promise<Json> {
    return new Promise<Json>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Every way out (answer, abort, close, timeout) comes through here, so no timer outlives the request.
      const finish = (response: Json) => {
        clearTimeout(timer);
        waiting.delete(request.id);
        signal?.removeEventListener("abort", onAbort);
        resolve(response);
      };
      const onAbort = () => {
        const pending = record.pendingPermissions.some((p) => p.id === request.id);
        record.pendingPermissions = record.pendingPermissions.filter((p) => p.id !== request.id);
        this.touch(record);
        const response = { behavior: "deny" as const, message: "The turn was aborted." };
        finish(response);
        // UIs showing the prompt must drop it.
        if (pending) this.emit({ type: "permission.resolved", agentId: record.id, requestId: request.id, response: { ...response, cancelled: true } });
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.set(request.id, finish);
      record.pendingPermissions.push(request);
      record.updatedAt = now();
      this.markDirty(record.id);
      this.flush();
      // Node's timers wrap past 2^31-1 ms to 1ms: clamp; unset, non-finite or <= 0 means never.
      const configured = this.options.permissionTimeoutMs;
      const timeoutMs = typeof configured === "number" && Number.isFinite(configured) && configured > 0 ? Math.min(configured, MAX_TIMER_MS) : 0;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          // Answered or cancelled meanwhile: nothing to do.
          if (waiting.get(request.id) !== finish) return;
          record.pendingPermissions = record.pendingPermissions.filter((p) => p.id !== request.id);
          this.touch(record);
          this.note(`permission.timeout ${record.id} ${request.id} after ${timeoutMs}ms`);
          const response = { behavior: "deny" as const, message: "Permission request timed out" };
          finish(response);
          const resolution = { ...response, cancelled: true, reason: "timeout" };
          this.emit({ type: "permission.resolved", agentId: record.id, requestId: request.id, response: resolution });
          this.fire("agent.permission.after", { agent: this.hookAgent(record), requestId: request.id, resolution });
        }, timeoutMs);
        timer.unref?.();
      }
      this.note(`permission.requested ${record.id} ${request.id} ${request.name}`);
      this.emit({ type: "permission.requested", agentId: record.id, request });
      this.fire("agent.permission.before", { agent: this.hookAgent(record), request });
    });
  }

  async answerPermission(id: string, requestId: string, response: PermissionResponse): Promise<void> {
    const record = this.require(id);
    const resolve = this.live.get(id)?.waiting.get(requestId);
    if (!resolve || !record.pendingPermissions.some((p) => p.id === requestId)) {
      throw new Error(`No pending request ${requestId} on ${id}`);
    }
    record.pendingPermissions = record.pendingPermissions.filter((p) => p.id !== requestId);
    this.touch(record);
    this.note(`permission.resolved ${id} ${requestId} ${String(response.behavior)}`);
    resolve(response);
    this.emit({ type: "permission.resolved", agentId: id, requestId, response });
    this.fire("agent.permission.after", { agent: this.hookAgent(record), requestId, resolution: response });
  }

  /** Sends to one agent are handled one at a time, in order. */
  send(id: string, text: string, options: SendOptions = {}): Promise<{ turnId?: string }> {
    return this.inOrder(id, () => this.sendNow(id, text, options));
  }

  /** Runs after the agent's earlier sends (and deletes) and before its later ones. */
  private inOrder<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.sendLocks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined);
    this.sendLocks.set(id, tail);
    void tail.then(() => {
      if (this.sendLocks.get(id) === tail) this.sendLocks.delete(id);
    });
    return next;
  }

  private async sendNow(id: string, text: string, options: SendOptions): Promise<{ turnId?: string }> {
    const record = this.require(id);
    if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
    const images = options.images?.length ? options.images.map((img) => ({ mimeType: img.mimeType, data: img.data })) : undefined;
    const piImages = images?.map((img) => ({ type: "image" as const, mimeType: img.mimeType, data: img.data }));
    const entry = options.redelivery ? undefined : { id: `msg-${this.nextJournal++}`, text, ...(images ? { images } : {}) };
    if (entry) {
      (record.outbox ??= []).push(entry);
      this.markDirty(id);
      this.indexDirty = true;
      this.flush();
    }
    this.lastActive.set(id, Date.now());
    let live = this.live.get(id);
    if (!live) {
      try {
        live = await this.open(record, "resume");
      } catch (error) {
        // Could not open (unknown model, provider error): replaying it at every start would fail the same way.
        if (entry && record.outbox?.includes(entry)) {
          record.outbox = record.outbox.filter((e) => e !== entry);
          this.markDirty(id);
          this.indexDirty = true;
          this.flush();
        }
        throw error;
      }
    }
    const behavior = options.activeTurnBehavior ?? "steer";
    this.note(`send ${id} ${behavior} ${text.slice(0, 60).replace(/\s+/g, " ")}`);
    if (live.session.isStreaming) {
      if (behavior === "interrupt") {
        await live.session.abort();
        await live.session.waitForIdle();
      } else if (behavior === "queue") {
        await live.session.followUp(text, piImages);
        return {};
      } else {
        await live.session.steer(text, piImages);
        return {};
      }
    }
    // The previous run ended its turn but has not settled: wait, then fold in if it went on.
    const settling = this.activeRuns.get(id);
    if (settling) {
      await settling;
      if (live.session.isStreaming) {
        await live.session.followUp(text, piImages);
        return {};
      }
    }
    // Already waiting for a slot: this message joins the prompt that starts when it comes.
    const queued = this.slotQueue.get(id);
    if (queued) {
      queued.push({ text, ...(images ? { images } : {}) });
      const turnId = this.reservedTurns.get(id);
      return turnId ? { turnId } : {};
    }
    this.setStatus(record, "running");
    this.touch(record);
    if (this.slots && !this.holding.has(id)) {
      this.slotQueue.set(id, [{ text, ...(images ? { images } : {}) }]);
      const turnId = this.reserveTurn(id);
      this.note(`slot wait ${id}`);
      const wait = this.slots.acquire().then(async () => {
        const entries = this.slotQueue.get(id) ?? [];
        this.slotQueue.delete(id);
        if (record.archivedAt || entries.length === 0 || this.agents.get(id) !== record) {
          this.slots!.release();
          this.afterRun(record);
          return;
        }
        this.holding.add(id);
        try {
          // Closed meanwhile (idle, reload): reopen rather than drop the messages.
          const current = this.live.get(id) ?? (await this.open(record, "resume"));
          const combinedImages = entries.flatMap((e) => e.images ?? []);
          const texts = entries.map((e) => e.text);
          await this.startRun(record, current, texts.join("\n\n"), combinedImages.length ? combinedImages : undefined, texts);
        } catch (error) {
          this.note(`${id} could not start its queued run: ${errorText(error)}`);
          // `send` already handed out this turn's id: it ends, failed, rather than never.
          const reserved = this.reservedTurns.get(id);
          if (reserved) {
            this.reservedTurns.delete(id);
            this.failUnstarted(record, reserved, authHint(errorText(error)), entries.map((e) => e.text));
          }
          this.afterRun(record);
        }
      });
      this.runs.add(wait);
      void wait.finally(() => this.runs.delete(wait));
      return { turnId };
    }
    if (this.slots) this.holding.add(id);
    const turnId = await this.startRun(record, live, text, images);
    return turnId ? { turnId } : {};
  }

  /** Takes the next turn id now; the next `agent_start` of this agent uses it. */
  private reserveTurn(id: string): string {
    const turnId = `turn-${this.nextTurn++}`;
    this.indexDirty = true;
    this.reservedTurns.set(id, turnId);
    return turnId;
  }

  /** Resolves with the turn id the prompt will run under; undefined when folded into a running turn. */
  /** `parts`: the messages `text` joins (each one an outbox entry's text). */
  private async startRun(record: AgentRecord, live: Live, text: string, images?: ImageAttachment[], parts = [text]): Promise<string | undefined> {
    // The previous run may have ended its turn but not settled yet; a prompt now would collide.
    const previous = this.activeRuns.get(record.id);
    if (previous) await previous;
    const piImages = images?.map((img) => ({ type: "image" as const, mimeType: img.mimeType, data: img.data }));
    if (live.session.isStreaming) {
      await live.session.followUp(text, piImages);
      return undefined;
    }
    const turnId = this.reservedTurns.get(record.id) ?? this.reserveTurn(record.id);
    const run = live.session
      .prompt(text, piImages ? { images: piImages } : undefined)
      .catch((error: unknown) => {
        const message = authHint(errorText(error));
        this.note(`${record.id} prompt failed: ${message}`);
        // Still reserved: it failed before `agent_start` (no auth, no model), so no `agent_end` follows.
        if (this.reservedTurns.get(record.id) === turnId) {
          this.reservedTurns.delete(record.id);
          this.failUnstarted(record, turnId, message, parts);
        }
      })
      .finally(() => this.afterRun(record));
    this.activeRuns.set(record.id, run);
    this.runs.add(run);
    void run.finally(() => this.runs.delete(run));
    return turnId;
  }

  /**
   * Ends a turn that never started (its prompt was refused) as failed, as `agent_end` would, and
   * drops its messages from the outbox: re-sent at every start they would fail the same way again.
   */
  private failUnstarted(record: AgentRecord, turnId: string, message: string, texts: string[]): void {
    if (this.agents.get(record.id) !== record) return;
    // One outbox entry per message, matched exactly: an unrelated short message that happens to be
    // a substring of a failed one stays queued.
    for (const text of texts) {
      const at = record.outbox?.findIndex((entry) => entry.text === text) ?? -1;
      if (at < 0) continue;
      record.outbox = record.outbox!.filter((_, i) => i !== at);
      this.markDirty(record.id);
    }
    const outcome: TurnOutcome = { kind: "failed", error: { message } };
    this.note(`turn.end ${record.id} ${turnId} failed (not started)`);
    this.emit({ type: "turn.ended", agentId: record.id, turnId, outcome });
    // Durable: `fire` writes the outbox change together with the journal entry.
    this.fire("agent.turn.after", { agent: this.hookAgent(record), turnId, outcome });
  }

  private afterRun(record: AgentRecord): void {
    this.activeRuns.delete(record.id);
    const live = this.live.get(record.id);
    if (live?.session.isStreaming) return;
    if (this.holding.delete(record.id)) this.slots?.release();
    // A message waiting for a slot keeps the agent "running" until its run starts.
    if (this.slotQueue.has(record.id)) return;
    // The prompt ended without starting a turn: its reservation must not stamp a later one.
    this.reservedTurns.delete(record.id);
    if (record.status === "running") this.setStatus(record, "idle");
    this.touch(record);
    for (const waiter of this.idleWaiters.get(record.id) ?? []) waiter.resolve();
    this.idleWaiters.delete(record.id);
  }

  /** Turn slots in use (with `maxRunningTurns`). */
  slotsInUse(): number {
    return this.holding.size;
  }

  /** Agents with an open Pi session right now. */
  liveCount(): number {
    return this.live.size;
  }

  /** Working directory of an open Pi session (by Pi `sessionId`), if known. */
  cwdForSession(sessionId: string | undefined): string | undefined {
    if (!sessionId) return undefined;
    return this.sessionCwds.get(sessionId);
  }

  /** Effective `SystemPromptBase` of an open Pi session (by Pi `sessionId`), if known. */
  promptBaseForSession(sessionId: string | undefined): SystemPromptBase | undefined {
    if (!sessionId) return undefined;
    return this.sessionPromptBases.get(sessionId);
  }

  /** Full conversation messages from the live session or persisted Pi session file. */
  messagesOf(id: string): unknown[] {
    const live = this.live.get(id);
    if (live) return structuredClone(live.session.messages);
    const record = this.agents.get(id);
    if (!record?.sessionFile || !existsSync(record.sessionFile)) return [];
    try {
      const sm = SessionManager.open(record.sessionFile, path.join(this.options.dataDir, "sessions"), record.cwd);
      return structuredClone(sm.buildSessionContext().messages);
    } catch {
      return [];
    }
  }

  /** Current context window usage if the session is open. */
  contextUsage(id: string): ContextUsageInfo | null {
    const usage = this.live.get(id)?.session.getContextUsage();
    if (!usage) return null;
    return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
  }

  /** Resolves when the agent has no run in progress. */
  async waitIdle(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live?.session.isStreaming && this.agents.get(id)?.status !== "running") return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.set(id, [...(this.idleWaiters.get(id) ?? []), { resolve }]);
    });
  }

  private onEvent(record: AgentRecord, event: AgentSessionEvent): void {
    this.lastActive.set(record.id, Date.now());
    switch (event.type) {
      case "agent_start": {
        const turnId = this.reservedTurns.get(record.id) ?? `turn-${this.nextTurn++}`;
        this.reservedTurns.delete(record.id);
        record.activeTurn = { turnId, startedAt: now() };
        this.setStatus(record, "running");
        record.updatedAt = now();
        this.markDirty(record.id);
        this.indexDirty = true;
        // At once: after a crash this is how the host knows the turn did not finish.
        this.flush();
        this.emit({ type: "turn.started", agentId: record.id, turnId });
        this.fire("agent.turn.before", { agent: this.hookAgent(record), turnId });
        break;
      }
      case "message_end": {
        const message = (event as {
          message?: {
            role?: string;
            stopReason?: string;
            usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } };
          };
        }).message;
        const turnId = record.activeTurn?.turnId ?? null;
        if (message?.role === "assistant") {
          const text = textOf(message);
          if (text) this.addTimeline(record, { type: "assistant_message", text });
          const raw = message.usage;
          const usage: MessageUsage | undefined =
            raw && (raw.input !== undefined || raw.output !== undefined)
              ? {
                  input: raw.input ?? 0,
                  output: raw.output ?? 0,
                  ...(raw.cacheRead !== undefined ? { cacheRead: raw.cacheRead } : {}),
                  ...(raw.cacheWrite !== undefined ? { cacheWrite: raw.cacheWrite } : {}),
                  ...(raw.totalTokens !== undefined ? { totalTokens: raw.totalTokens } : {}),
                  ...(raw.cost?.total !== undefined ? { cost: raw.cost.total } : {}),
                }
              : undefined;
          const context = this.contextUsage(record.id) ?? undefined;
          this.emit({
            type: "message.end",
            agentId: record.id,
            turnId,
            role: "assistant",
            text,
            ...(message.stopReason ? { stopReason: message.stopReason } : {}),
            ...(usage ? { usage } : {}),
            ...(context ? { context } : {}),
          });
        } else if (message?.role === "user") {
          const text = textOf(message);
          this.addTimeline(record, { type: "user_message", text });
          this.emit({ type: "message.end", agentId: record.id, turnId, role: "user", text });
          // In the transcript now (messages that waited for a slot arrive joined into one).
          if (record.outbox?.length) {
            const before = record.outbox.length;
            record.outbox = record.outbox.filter((entry) => !text.includes(entry.text));
            if (record.outbox.length !== before) {
              this.markDirty(record.id);
              this.flush();
            }
          }
        }
        break;
      }
      case "message_update": {
        const update = (event as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent;
        if (this.eventListeners.size === 0 || !update?.type) break;
        const turnId = record.activeTurn?.turnId ?? null;
        if (update.type === "text_delta" && update.delta) {
          this.emit({ type: "delta", agentId: record.id, turnId, text: update.delta });
        } else if (update.type === "thinking_start") {
          this.emit({ type: "thinking", agentId: record.id, turnId, phase: "start" });
        } else if (update.type === "thinking_delta" && update.delta) {
          this.emit({ type: "thinking", agentId: record.id, turnId, phase: "delta", text: update.delta });
        } else if (update.type === "thinking_end") {
          this.emit({ type: "thinking", agentId: record.id, turnId, phase: "end" });
        }
        break;
      }
      case "tool_execution_start": {
        const start = event as { toolCallId?: string; toolName: string; args?: Json };
        this.addTimeline(record, timelineToolItem(start.toolName, start.args ?? {}));
        this.emit({
          type: "tool.start",
          agentId: record.id,
          turnId: record.activeTurn?.turnId ?? null,
          callId: start.toolCallId ?? "",
          toolName: start.toolName,
          args: structuredClone(start.args ?? {}),
        });
        break;
      }
      case "tool_execution_end": {
        const end = event as {
          toolCallId?: string;
          toolName: string;
          result?: { content?: unknown };
          isError?: boolean;
          durationMs?: number;
        };
        const content = end.result?.content;
        const text = textOf({ content });
        const images: ImageAttachment[] = Array.isArray(content)
          ? content
              .filter(
                (p): p is { type: "image"; mimeType: string; data: string } =>
                  p?.type === "image" && typeof p.mimeType === "string" && typeof p.data === "string",
              )
              .map((p) => ({ mimeType: p.mimeType, data: p.data }))
          : [];
        this.emit({
          type: "tool.end",
          agentId: record.id,
          turnId: record.activeTurn?.turnId ?? null,
          callId: end.toolCallId ?? "",
          toolName: end.toolName,
          isError: Boolean(end.isError),
          ...(end.durationMs !== undefined ? { durationMs: end.durationMs } : {}),
          ...(text ? { text } : {}),
          ...(images.length > 0 ? { images } : {}),
        });
        break;
      }
      case "agent_end": {
        const turnId = record.activeTurn?.turnId ?? null;
        const messages = (event as { messages?: Array<{ role?: string; stopReason?: string; errorMessage?: string }> })
          .messages ?? [];
        const last = messages.findLast((m) => m.role === "assistant");
        let outcome: TurnOutcome = { kind: "completed" };
        if (last?.stopReason === "aborted") outcome = { kind: "canceled", reason: "interrupted" };
        else if (last?.stopReason === "error") {
          outcome = { kind: "failed", error: { message: last.errorMessage ?? "error" } };
        }
        record.activeTurn = null;
        this.touch(record);
        this.note(`turn.end ${record.id} ${turnId} ${outcome.kind}`);
        this.emit({ type: "turn.ended", agentId: record.id, turnId, outcome });
        this.fire("agent.turn.after", { agent: this.hookAgent(record), turnId, outcome });
        break;
      }
    }
  }

  private addTimeline(record: AgentRecord, item: Json): void {
    const entry: TimelineEntry = { turnId: record.activeTurn?.turnId ?? null, item };
    const list = this.timelines.get(record.id) ?? [];
    list.push(entry);
    if (list.length > TIMELINE_LIMIT) list.splice(0, list.length - TIMELINE_LIMIT);
    this.timelines.set(record.id, list);
    // Written with the next flush, as before (no save of its own).
    this.markDirty(record.id);
    this.emit({ type: "timeline", agentId: record.id, turnId: entry.turnId, item });
  }

  /** The entries of the agent's latest turn. */
  private tailTurn(id: string): TimelineEntry[] {
    const list = this.timelines.get(id) ?? [];
    const lastTurn = list.findLast((entry) => entry.turnId !== null)?.turnId ?? null;
    return lastTurn ? list.filter((entry) => entry.turnId === lastTurn) : list.slice(-1);
  }

  async archive(id: string): Promise<{ archivedAt: string }> {
    const record = this.require(id);
    if (record.archivedAt) return { archivedAt: record.archivedAt };
    record.archivedAt = now();
    await this.close(id, true);
    this.setStatus(record, "closed");
    this.timelines.delete(id);
    this.extraTools.delete(id);
    this.extraExtensions.delete(id);
    this.mcpServers.delete(id);
    record.outbox = [];
    record.updatedAt = now();
    this.markDirty(id);
    this.flush();
    this.note(`archive ${id}`);
    this.emit({ type: "archived", agentId: id });
    this.fire("agent.archive.after", { agent: this.hookAgent(record), archivedAt: record.archivedAt });
    return { archivedAt: record.archivedAt };
  }

  /** Clears `archivedAt`; the status stays `closed` and the next send reopens the session. */
  async unarchive(id: string): Promise<AgentInfo> {
    const record = this.require(id);
    if (record.archivedAt) {
      record.archivedAt = null;
      record.updatedAt = now();
      this.markDirty(id);
      this.flush();
      this.note(`unarchive ${id}`);
      this.emit({ type: "updated", agentId: id });
    }
    return this.info(id)!;
  }

  /** Stops the session and removes the agent for good: its record, timeline and own session file. */
  delete(id: string): Promise<{ deleted: boolean }> {
    // In line with sends: one arriving mid-delete must not reopen a session for a vanishing record.
    return this.inOrder(id, () => this.deleteNow(id));
  }

  private async deleteNow(id: string): Promise<{ deleted: boolean }> {
    const record = this.agents.get(id);
    if (!record) return { deleted: false };
    await this.close(id, true);
    this.setStatus(record, "closed");
    // Can throw (e.g. a locked file on Windows): the agent then stays and the caller may retry.
    rmSync(path.join(this.stateDir, "agents", `${id}.json`), { force: true, maxRetries: 5, retryDelay: 50 });
    const agent = this.hookAgent(record);
    // Off every map: a late `afterRun` or flush finds no record to write back.
    this.agents.delete(id);
    this.dirtyAgents.delete(id);
    this.timelines.delete(id);
    this.extraTools.delete(id);
    this.extraExtensions.delete(id);
    this.mcpServers.delete(id);
    this.lastActive.delete(id);
    this.slotQueue.delete(id);
    this.reservedTurns.delete(id);
    for (const waiter of this.idleWaiters.get(id) ?? []) waiter.resolve();
    this.idleWaiters.delete(id);
    this.interrupted = this.interrupted.filter((t) => t.id !== id);
    this.indexDirty = true;
    this.flush();
    // `close` aborted the run: let it settle (bounded) before its session file goes.
    const run = this.activeRuns.get(id);
    if (run) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([run.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, DELETE_DRAIN_MS)))]);
      clearTimeout(timer);
    }
    if (this.holding.delete(id)) this.slots?.release();
    const sessions = path.join(this.options.dataDir, "sessions");
    if (record.sessionFile && isInside(record.sessionFile, sessions) && ![...this.agents.values()].some((a) => a.sessionFile === record.sessionFile)) {
      try {
        rmSync(record.sessionFile, { force: true, maxRetries: 5, retryDelay: 50 });
      } catch (error) {
        this.note(`delete ${id}: session file left behind (${errorText(error)})`);
      }
    }
    this.note(`delete ${id}`);
    this.emit({ type: "deleted", agentId: id });
    this.fire("agent.delete.after", { agent });
    return { deleted: true };
  }

  /** Stops the agent's session; pending requests end as denied. */
  private async close(id: string, archived: boolean): Promise<void> {
    // An open in flight would leave a session behind the close: let it land, then close it. Not for
    // archive/delete (`archived`): that open disposes its own session once it sees them, and waiting
    // here would hang them on a slow `agent.open.before` hook.
    if (!archived) await this.opening.get(id)?.catch(() => undefined);
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    this.sessionCwds.delete(live.session.sessionId);
    this.sessionPromptBases.delete(live.session.sessionId);
    const record = this.require(id);
    for (const [requestId, resolve] of live.waiting) {
      const response = { behavior: "deny" as const, message: archived ? "The agent was archived." : "The session closed." };
      resolve(response);
      live.waiting.delete(requestId);
      this.emit({ type: "permission.resolved", agentId: id, requestId, response: { ...response, cancelled: true } });
    }
    record.pendingPermissions = [];
    this.markDirty(id);
    if (live.session.isStreaming) await live.session.abort().catch(() => undefined);
    live.unsubscribe();
    await disposeSession(live.session, Boolean(live.bound));
    if (!archived) {
      this.emit({ type: "closed", agentId: id });
      this.fire("agent.close.after", { agent: this.hookAgent(record) });
    }
  }

  /** A turn runs, waits for approval or for a slot: closing the session now would cut it. */
  private busy(id: string): boolean {
    const record = this.require(id);
    return Boolean(this.live.get(id)?.session.isStreaming) || record.status === "running" || record.pendingPermissions.length > 0 ||
      this.slotQueue.has(id) || this.holding.has(id) || this.activeRuns.has(id);
  }

  /** Closes sessions idle longer than `idleCloseMs`; the record stays and reopens on the next send. */
  async closeIdle(): Promise<string[]> {
    const limit = this.options.idleCloseMs ?? 0;
    if (limit <= 0) return [];
    const closed: string[] = [];
    for (const [id, live] of [...this.live]) {
      const record = this.agents.get(id);
      if (!record || this.busy(id)) continue;
      if (Date.now() - (this.lastActive.get(id) ?? 0) < limit) continue;
      await this.close(id, false);
      this.setStatus(record, "closed");
      this.touch(record);
      this.note(`idle-close ${id}`);
      closed.push(id);
    }
    return closed;
  }

  /**
   * Drops archived agents past `archivedRetentionMs` and, oldest first, past `maxArchivedAgents`:
   * their record, timeline and file. An agent something still refers to stays: outbox entries, an
   * undelivered hook, an interrupted turn, or a child that is not archived. Returns the dropped ids.
   */
  pruneArchived(nowMs = Date.now()): string[] {
    const maxAge = this.options.archivedRetentionMs ?? 30 * DAY_MS;
    const rawCap = this.options.maxArchivedAgents ?? 500;
    const cap = rawCap > 0 ? rawCap : Infinity;
    const archived = [...this.agents.values()]
      .filter((a) => a.archivedAt)
      .sort((a, b) => a.archivedAt!.localeCompare(b.archivedAt!));
    let excess = archived.length - cap;
    if (excess <= 0 && maxAge <= 0) return [];
    const referenced = new Set<string>([
      ...this.interrupted.map((t) => t.id),
      ...this.journal.map((e) => (e.payload as { agent?: { id?: string } } | null)?.agent?.id ?? ""),
    ]);
    // Ancestors of every agent that is not archived, journaled or interrupted stay too (up to the root).
    const protectedIds = new Set<string>([
      ...[...this.agents.values()].filter((a) => !a.archivedAt).map((a) => a.id),
      ...referenced,
    ]);
    for (const id of protectedIds) {
      const seen = new Set<string>([id]);
      for (let parent = this.agents.get(id)?.parentId; parent && !seen.has(parent); parent = this.agents.get(parent)?.parentId) {
        seen.add(parent);
        referenced.add(parent);
      }
    }
    const pruned: string[] = [];
    for (const record of archived) {
      const expired = maxAge > 0 && nowMs - Date.parse(record.archivedAt!) > maxAge;
      if (!expired && excess <= 0) break; // Sorted oldest first: the rest are newer and within the cap.
      if (
        record.status !== "closed" || this.live.has(record.id) || record.outbox?.length || referenced.has(record.id) ||
        this.activeRuns.has(record.id) || this.slotQueue.has(record.id) || this.holding.has(record.id)
      ) continue;
      // Files first: a failed removal leaves the record, and the next prune retries.
      rmSync(path.join(this.stateDir, "agents", `${record.id}.json`), { force: true });
      const sessions = path.join(this.options.dataDir, "sessions");
      if (record.sessionFile && isInside(record.sessionFile, sessions) && ![...this.agents.values()].some((a) => a !== record && a.sessionFile === record.sessionFile)) {
        rmSync(record.sessionFile, { force: true });
      }
      this.agents.delete(record.id);
      this.timelines.delete(record.id);
      this.extraTools.delete(record.id);
      this.extraExtensions.delete(record.id);
      this.mcpServers.delete(record.id);
      this.lastActive.delete(record.id);
      this.dirtyAgents.delete(record.id);
      pruned.push(record.id);
      excess -= 1;
    }
    if (pruned.length > 0) {
      this.indexDirty = true;
      this.flush();
      this.note(`pruned ${pruned.length} archived agents: ${pruned.join(", ")}`);
    }
    return pruned;
  }

  /** Host shutdown: sessions closed, records saved. Pending requests end as denied. */
  async shutdown(): Promise<void> {
    clearInterval(this.idleSweep);
    clearInterval(this.pruneTimer);
    // At once: stuck MCP servers then share one dispose timeout instead of adding theirs up.
    await Promise.allSettled(
      [...this.live.keys()].map(async (id) => {
        const record = this.agents.get(id);
        await this.close(id, false);
        if (record && record.status !== "closed") this.setStatus(record, "idle");
      }),
    );
    this.flush();
  }

  // ---------------------------------------------------------------- persistence

  // Layout: state/index.json (counters, workspaces, hook journal) and state/agents/<id>.json (one
  // record and its timeline). A flush writes only the agents marked dirty, and the index when it changed.
  private get stateDir(): string {
    return path.join(this.options.dataDir, "state");
  }

  /** Agents whose record or timeline changed since the last flush. */
  private readonly dirtyAgents = new Set<string>();
  /** Counters, workspaces, journal or interrupted turns changed since the last flush (true: first flush writes it). */
  private indexDirty = true;

  private markDirty(id: string): void {
    this.dirtyAgents.add(id);
  }

  /** Coalesces writes; `shutdown` flushes. A kill -9 may lose the last SAVE_DELAY_MS of changes. */
  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      try {
        this.flush();
      } catch (error) {
        // A timer has no caller to throw to: what did not get written stays dirty and is retried.
        this.note(`save failed: ${errorText(error)}; retrying`);
        setTimeout(() => this.save(), SAVE_RETRY_MS).unref?.();
      }
    }, SAVE_DELAY_MS);
  }

  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const agentsDir = path.join(this.stateDir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    // The index first: a crash between the two writes must never leave an agent file ahead of the
    // index's `interrupted`/journal (a restart would then see status "closed" and never resume it);
    // an index ahead of an agent file is the safe side (load() raises the counters from the files).
    if (this.indexDirty) {
      writeAtomic(
        path.join(this.stateDir, "index.json"),
        JSON.stringify({
          version: 2,
          nextId: this.nextId,
          nextTurn: this.nextTurn,
          nextRequest: this.nextRequest,
          nextJournal: this.nextJournal,
          workspaces: Object.fromEntries(this.workspaces),
          journal: this.journal,
          // Turns the daemon died in that `recover()` has not ended or resumed yet.
          interrupted: this.interrupted,
        }),
      );
      this.indexDirty = false;
    }
    for (const id of [...this.dirtyAgents]) {
      const record = this.agents.get(id);
      // Off the set only once written: a failed write is retried by the next flush.
      if (record) writeAtomic(path.join(agentsDir, `${id}.json`), JSON.stringify({ record, timeline: this.timelines.get(id) ?? [] }));
      this.dirtyAgents.delete(id);
    }
  }

  /** A state file's JSON; a corrupt one is moved aside to `<file>.<ms>.corrupt` (undefined) rather than stopping the start. */
  private readState(file: string): any {
    const text = readFileSync(file, "utf8");
    try {
      return JSON.parse(text);
    } catch (error) {
      const aside = `${file}.${Date.now()}.corrupt`;
      renameSync(file, aside);
      this.note(`state: ${file} is not valid JSON (${errorText(error)}); moved to ${aside}`);
      return undefined;
    }
  }

  /** Records survive a restart; sessions reopen lazily, a turn that was running is over. */
  private load(): void {
    const legacy = path.join(this.options.dataDir, "agents.json");
    const indexFile = path.join(this.stateDir, "index.json");
    let index: any;
    let agents: AgentRecord[] = [];
    let timelines: Record<string, TimelineEntry[]> = {};
    let migrated = false;
    /** The index was corrupt and moved aside: a new one is written before anything else happens. */
    let rebuiltIndex = false;
    const agentsDir = path.join(this.stateDir, "agents");
    const agentFiles = existsSync(agentsDir) ? readdirSync(agentsDir).filter((name) => name.endsWith(".json")) : [];
    // Agent files without an index (it was lost): rebuild the index from them, never start empty
    // and hand out `agent-1` over an existing agent.
    if (existsSync(indexFile) || agentFiles.length > 0) {
      if (existsSync(indexFile)) {
        index = this.readState(indexFile);
        const counter = (v: unknown) => Number.isInteger(v) && (v as number) >= 1;
        if (index !== undefined && !(index && typeof index === "object" && !Array.isArray(index) && counter(index.nextId) && counter(index.nextTurn) && counter(index.nextRequest))) {
          const aside = `${indexFile}.${Date.now()}.corrupt`;
          renameSync(indexFile, aside);
          this.note(`state: ${indexFile} is not a valid index; moved to ${aside}`);
          index = undefined;
        }
      } else {
        this.note(`state: ${indexFile} is missing; rebuilding it from ${agentFiles.length} agent file(s)`);
      }
      if (index === undefined) {
        // Counters lost: start them past anything an earlier run can have handed out (epoch ms),
        // so no agent (also a deleted one's), turn, request or hook id is ever reused.
        const fresh = Date.now();
        index = { nextId: fresh, nextTurn: fresh, nextRequest: fresh, nextJournal: fresh };
        this.indexDirty = true;
        rebuiltIndex = true;
      }
      for (const name of agentFiles) {
        const state = this.readState(path.join(agentsDir, name)) as { record?: AgentRecord; timeline?: TimelineEntry[] } | undefined;
        if (!state?.record?.id) continue;
        agents.push(state.record);
        timelines[state.record.id] = state.timeline ?? [];
      }
    } else if (existsSync(legacy)) {
      // One file with everything (the first layout): read it, the next flush writes the new one.
      index = JSON.parse(readFileSync(legacy, "utf8"));
      agents = index.agents;
      timelines = index.timelines ?? {};
      renameSync(legacy, `${legacy}.migrated`);
      migrated = true;
    } else {
      return;
    }
    this.nextId = index.nextId;
    this.nextTurn = index.nextTurn;
    this.nextRequest = index.nextRequest;
    // An agent file written just before a crash may be ahead of the index.
    for (const agent of agents) {
      const n = Number(/^agent-(\d+)$/.exec(agent.id)?.[1]);
      if (Number.isInteger(n) && n >= this.nextId) this.nextId = n + 1;
    }
    for (const [id, cwd] of Object.entries((index.workspaces ?? {}) as Record<string, string>)) {
      this.workspaces.set(id, cwd);
    }
    this.journal = index.journal ?? [];
    this.nextJournal = index.nextJournal ?? 1;
    // Left by a start that crashed during `recover()`; a turn found running below replaces its entry.
    this.interrupted = Array.isArray(index.interrupted) ? index.interrupted : [];
    for (const agent of agents) {
      const before = JSON.stringify(agent);
      agent.thinkingOptionId ??= null;
      // Empty strings mean no parent.
      agent.parentId = agent.parentId || null;
      // A turn the daemon died in: `recover()` ends or resumes it.
      if (!agent.archivedAt && (agent.activeTurn || agent.status === "running")) {
        this.interrupted = this.interrupted.filter((t) => t.id !== agent.id);
        this.interrupted.push({
          id: agent.id,
          turnId: agent.activeTurn?.turnId ?? null,
          waitingOn: agent.pendingPermissions.map((p) => p.title || p.name),
        });
      }
      // Sessions are not open after a start; they open on the next send.
      agent.status = "closed";
      agent.activeTurn = null;
      agent.pendingPermissions = [];
      this.agents.set(agent.id, agent);
      // Only records the load changed are rewritten; the rest stay as they are on disk.
      if (migrated || JSON.stringify(agent) !== before) this.markDirty(agent.id);
    }
    for (const [id, entries] of Object.entries(timelines)) {
      if (this.agents.has(id) && !this.agents.get(id)!.archivedAt) this.timelines.set(id, entries);
    }
    // Written now: a crash before the first save must not leave only `agents.json.migrated`, or no
    // index at all (the next start would see no agents and hand out agent-1 over an existing file).
    if (migrated || rebuiltIndex) this.flush();
  }
}

export interface SendOptions {
  activeTurnBehavior?: "steer" | "queue" | "interrupt";
  images?: ImageAttachment[];
  /** Internal: not recorded in the outbox (a re-sent outbox entry, or the host's own resume note). */
  redelivery?: boolean;
}

/** The SDK's `AgentApi` over a host: what plugins get instead of the host itself. */
export function createAgentApi(host: PiAgentHost): AgentApi {
  return {
    list: (options) => host.list(options),
    get: (id) => host.info(id),
    create: (input) => host.createAgent(input),
    update: (id, patch) => host.updateAgent(id, patch),
    send: (id, text, options: SdkSendOptions = {}) =>
      host.send(id, text, {
        ...(options.behavior ? { activeTurnBehavior: options.behavior } : {}),
        ...(options.images ? { images: options.images } : {}),
      }),
    archive: (id) => host.archive(id),
    unarchive: (id) => host.unarchive(id),
    delete: (id) => host.delete(id),
    answerPermission: (id, requestId, response) => host.answerPermission(id, requestId, response),
    setMetadata: (id, patch) => host.setMetadata(id, patch),
    reload: (id) => host.reload(id),
    compact: (id, instructions) => host.compact(id, instructions),
    reset: (id) => host.reset(id),
    abort: (id) => host.abort(id),
    timeline: (id) => host.timeline(id),
    messages: (id) => host.messagesOf(id),
    contextUsage: (id) => host.contextUsage(id),
    subscribe: (listener) => host.subscribe(listener),
    workspaceOf: (cwd) => host.workspaceOf(cwd),
    modes: AGENT_MODES,
  };
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** `over` wins; nested plain objects merge, everything else is replaced. */
export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    out[key] = isPlain(value) && isPlain(out[key]) ? deepMerge(out[key] as Record<string, unknown>, value) : value;
  }
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A counting semaphore; waiters are served in order. */
export class Semaphore {
  private free: number;
  private readonly waiters: Array<() => void> = [];

  constructor(size: number) {
    this.free = size;
  }

  /** Resolves true once a slot is held, or false if `signal` aborts first (no slot taken). */
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        const at = this.waiters.indexOf(grant);
        if (at >= 0) this.waiters.splice(at, 1);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.free += 1;
  }
}

/** Write, then rename into place. Retried briefly on EPERM/EBUSY/EACCES (Windows: a scanner or indexer holding the file). */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      writeFileSync(tmp, text);
      renameSync(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}
