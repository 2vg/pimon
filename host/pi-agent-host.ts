// The agent host over the Pi SDK: one Pi AgentSession per agent, with the agent tree (parent,
// metadata, archive), pending permission requests and their answers, send with
// steer/queue/interrupt, timelines, turn slots, a durable hook journal and crash recovery.
// Permission requests come from Pi's `tool_call` hook, so every tool call can reach
// `agent.permission.before`. Plugins never see this class: they get `createAgentApi(host)` (the
// SDK's `AgentApi`) and lifecycle hooks (sdk/plugin.ts).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "@earendil-works/pi-ai/compat";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  type ExtensionAPI,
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
import { KeyedMutex, MAX_TIMER_MS } from "../shared/async.ts";
import { THINKING_LEVEL_SET } from "../shared/constants.ts";
import { errorMessage } from "../shared/errors.ts";
import { mcpExtension, type McpServers } from "./mcp-servers.ts";
import { AGENT_ENV, HOME_ENV, prepareRegistry, RUN_ENV, sweepLeftovers, tagCommand } from "./process-sweep.ts";
import {
  AgentConflictError,
  AgentInputError,
  authHint,
  checkCwd,
  DEFAULT_MINIMAL_SYSTEM_PROMPT,
  deepMerge,
  disposeSession,
  isPromptBase,
  mcpServersOf,
  removeUnreferencedSessionFile,
  replaceModeSkills,
  textOf,
} from "./session-helpers.ts";
import {
  type AgentRecord,
  flushHostState,
  type Interrupted,
  type JournalEntry,
  loadHostState,
  type OrphanedPermission,
  type OutboxEntry,
  prepareStateDirs,
  writeAtomic,
} from "./state-store.ts";
import {
  ASK_USER_TOOL,
  AskUserInput,
  formatAnswers,
  guardedFileTools,
  type Json,
  type PermissionRequest,
  permissionRequestOf,
  protectedTarget,
  questionAnswers,
  READ_ONLY_BUILTINS,
  timelineToolItem,
} from "./tool-requests.ts";
import { Semaphore, TurnSlotTracker } from "./turn-scheduler.ts";

export type { AgentRecord, ModeId, ThinkingLevel };
export { AgentConflictError, AgentInputError, authHint, DEFAULT_MINIMAL_SYSTEM_PROMPT, deepMerge, Semaphore, writeAtomic };

const LOG_LIMIT = 5_000;
const TIMELINE_LIMIT = 200;
const SAVE_DELAY_MS = 50;
/** Retry interval after a failed background save. */
const SAVE_RETRY_MS = 1_000;
/** How long `delete` / `reset` waits for an aborted run to settle before removing its session file. */
const DELETE_DRAIN_MS = 2_000;
/** How long `shutdown` waits for in-flight session opens before exiting. */
const SHUTDOWN_OPEN_DRAIN_MS = 3_000;
/** Pi's built-in tool names: a plugin tool by one of these would replace the guarded builtin. */
const BUILTIN_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "bash", "grep", "find", "ls", "powershell", ASK_USER_TOOL]);
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a long-running host drops archived agents past retention. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/**
 * Hooks delivered at least once: kept on disk until every handler succeeds, re-fired after a crash
 * (or a handler error) with `{ deliveryId, redelivered }` added to the payload.
 */
const DURABLE_HOOKS: ReadonlySet<string> = new Set(["agent.turn.after", "agent.archive.after"]);
/** Deliveries of one durable hook before it is dropped (a handler that always throws). */
const MAX_DELIVERIES = 5;

type Hook = (payload: any) => unknown;
type CloseReason = "closed" | "archived" | "deleted";

interface Live {
  session: AgentSession;
  unsubscribe: () => void;
  /** Answers for this agent's pending requests, by request id. */
  waiting: Map<string, (response: Json) => void>;
  /** The person's answers to `ask_user` calls, by tool call id, from the `tool_call` hook to `execute`. */
  answered: Map<string, Record<string, string>>;
  /** Extensions bound (declared MCP servers): they get `session_shutdown` before dispose. */
  bound?: boolean;
}

interface Waiter {
  resolve: () => void;
}

interface QueuedPrompt {
  text: string;
  images?: ImageAttachment[];
  outboxId?: string;
}

interface DispatchedOutbox {
  text: string;
  ids: string[];
}

export interface PiAgentHostOptions {
  dataDir: string;
  modelRuntime: ModelRuntime;
  /** `<provider>/<modelId>` to a Pi model. */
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
   * throws immediately instead of queueing. Unset: no cap.
   */
  maxActiveChildren?: number;
  /**
   * Cap on turns running at once. Further turns wait their turn. A turn blocked on
   * a permission request gives its slot up until answered, so a full cap never keeps a parent from
   * running the turn that answers. Unset: no cap.
   */
  maxRunningTurns?: number;
  /** Close a session idle this long (no run, no pending request); it reopens on the next send. 0: never. */
  idleCloseMs?: number;
  /**
   * A turn the daemon died in: `fail` ends it as failed, with what it was waiting on; `resume`
   * sends the agent a message to pick up where it stopped, so a tool call that waited on approval
   * asks again.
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

function now(): string {
  return new Date().toISOString();
}

export class PiAgentHost {
  readonly agents = new Map<string, AgentRecord>();
  readonly modelRuntime: ModelRuntime;
  private readonly live = new Map<string, Live>();
  /** Sessions being opened: concurrent sends, reloads and compactions share one open. */
  private readonly opening = new Map<string, Promise<Live>>();
  /** Set at shutdown: durable hooks are journaled but not delivered; the next start delivers them. */
  private hooksHeld = false;
  /** Set at shutdown: prevents newly completing opens from registering sessions after close. */
  private shuttingDown = false;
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
  private readonly idleWaiters = new Map<string, Waiter[]>();
  private nextId = 1;
  private nextTurn = 1;
  private nextRequest = 1;
  private nextJournal = 1;
  private readonly shutdownAbort = new AbortController();
  readonly log: string[] = [];
  private readonly logListeners = new Set<(line: string) => void>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private retrySaveTimer: ReturnType<typeof setTimeout> | undefined;
  private journal: JournalEntry[] = [];
  private interrupted: Interrupted[] = [];
  private orphanedPermissions: OrphanedPermission[] = [];
  private readonly lastActive = new Map<string, number>();
  private idleSweep: ReturnType<typeof setInterval> | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private readonly slots: TurnSlotTracker;
  /** Per-agent lifecycle/send serialization. */
  private readonly agentMutex = new KeyedMutex();
  /** Each agent's run in progress (until its prompt settles). */
  private readonly activeRuns = new Map<string, Promise<unknown>>();
  /** Messages for agents waiting on a slot; they start as one prompt when a slot arrives. */
  private readonly slotQueue = new Map<string, QueuedPrompt[]>();
  /** Abort controllers for agents currently waiting in `slots.semaphore.acquire()`. */
  private readonly slotWaitAborts = new Map<string, AbortController>();
  /** In-flight dispatched prompts mapped to their exact outbox entry IDs. */
  private readonly dispatchedOutbox = new Map<string, DispatchedOutbox[]>();
  /** The turn id a dispatched prompt's `agent_start` takes, so `send` can return it beforehand. */
  private readonly reservedTurns = new Map<string, string>();
  /** Tags on every tool process this host starts, to find leftovers of an earlier run. */
  readonly homeId: string;
  readonly runId = randomUUID();
  /** Where tool commands record their pids on platforms without readable environments. */
  private readonly registryDir: string;
  private readonly protectedDirs: string[];
  private readonly protectedExceptions: string[];
  private readonly stateDir: string;
  private readonly agentsDir: string;
  /** Agents whose record or timeline changed since the last flush. */
  private readonly dirtyAgents = new Set<string>();
  /** Counters, workspaces, journal or interrupted turns changed since the last flush. */
  private indexDirty = true;

  private readonly options: PiAgentHostOptions;

  constructor(options: PiAgentHostOptions) {
    this.options = options;
    this.modelRuntime = options.modelRuntime;
    mkdirSync(path.join(options.dataDir, "sessions"), { recursive: true });
    this.stateDir = path.join(options.dataDir, "state");
    this.agentsDir = prepareStateDirs(options.dataDir);
    this.homeId = createHash("sha1").update(path.resolve(options.dataDir)).digest("hex").slice(0, 16);
    this.slots = new TurnSlotTracker(options.maxRunningTurns);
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
        this.note(`prune failed: ${errorMessage(error)}`);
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
        this.note(`agent event listener failed: ${errorMessage(error)}`);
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
        // A handler failed: keep the entry so the next start delivers it again (at least once).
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
   * After a crash, once the plugins' hooks are registered: notify about permissions orphaned by
   * the crash, re-deliver unsettled durable hooks, then end (or resume) interrupted turns and
   * re-send outbox entries. Call once, after plugins start.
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
      this.note(`recover: could not sweep leftover tool processes: ${errorMessage(error)}`);
    }

    // Notify listeners/hooks about permission prompts that were pending when the previous daemon died.
    for (const orphan of this.orphanedPermissions.splice(0)) {
      const record = this.agents.get(orphan.agentId);
      if (!record || record.archivedAt) continue;
      const resolution = { behavior: "deny" as const, message: "The daemon restarted.", cancelled: true, reason: "daemon_restarted" };
      this.emit({ type: "permission.resolved", agentId: orphan.agentId, requestId: orphan.requestId, response: resolution });
      this.fire("agent.permission.after", { agent: this.hookAgent(record), requestId: orphan.requestId, resolution });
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
        await this.send(
          turn.id,
          `[Host] The daemon restarted while your last turn was running.${waiting} Check what was already done, then continue the task; repeat a tool call if it did not complete.`,
          { activeTurnBehavior: "steer", redelivery: true },
        );
        handled(turn);
        this.flush();
      } catch (error) {
        this.note(`recover: could not recover ${turn.id}: ${errorMessage(error)}`);
        broken.add(turn.id);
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
          await this.send(record.id, entry.text, {
            activeTurnBehavior: "queue",
            redelivery: true,
            ...(entry.images ? { images: entry.images } : {}),
          });
          resent += 1;
        }
      } catch (error) {
        // The rest stay in the outbox for the next start.
        this.note(`recover: could not re-send to ${record.id}: ${errorMessage(error)}`);
      }
    }
    return {
      redelivered,
      interrupted: interrupted.map((t) => t.id),
      killedGroups: killed.length,
      resentMessages: resent,
    };
  }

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
      await this.close(id, "closed");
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
      throw new AgentInputError("disabledTools must be a list of tool names");
    }
    if (patch.skillPaths !== undefined && (!Array.isArray(patch.skillPaths) || patch.skillPaths.some((p) => typeof p !== "string"))) {
      throw new AgentInputError("skillPaths must be a list of paths");
    }
    if (patch.systemPromptBase != null && !isPromptBase(patch.systemPromptBase)) {
      throw new AgentInputError(`systemPromptBase must be one of ${SYSTEM_PROMPT_BASES.join(", ")}`);
    }
    if (
      patch.systemPrompt !== undefined &&
      patch.systemPrompt !== null &&
      (typeof patch.systemPrompt !== "object" ||
        (patch.systemPrompt.mode !== "replace" && patch.systemPrompt.mode !== "append") ||
        typeof patch.systemPrompt.text !== "string")
    ) {
      throw new AgentInputError('systemPrompt must be { mode: "replace" | "append", text: string } or null');
    }
    if (
      patch.labels !== undefined &&
      (!patch.labels || typeof patch.labels !== "object" || Array.isArray(patch.labels) ||
        Object.values(patch.labels).some((v) => v !== null && typeof v !== "string"))
    ) {
      throw new AgentInputError("labels must map names to strings (null deletes)");
    }
    const live = this.live.get(id);
    const cwdChanged = patch.cwd !== undefined && patch.cwd !== record.cwd;
    if (cwdChanged) checkCwd(patch.cwd!);
    if (cwdChanged && this.busy(id)) {
      throw new AgentConflictError("Cannot change cwd while a turn is running");
    }
    const nextMcp = patch.mcpServers === undefined ? undefined : patch.mcpServers === null ? {} : mcpServersOf(patch.mcpServers);
    if (nextMcp === undefined || isDeepStrictEqual(nextMcp, this.mcpServers.get(id) ?? {})) {
      const needsReload = this.applyPatch(record, patch, cwdChanged);
      if (needsReload && (live || this.opening.has(id))) {
        await this.reload(id);
      } else if (live) {
        if (resolvedModel) await live.session.setModel(resolvedModel as never);
        if (patch.thinkingLevel !== undefined && patch.thinkingLevel !== null && THINKING_LEVEL_SET.has(patch.thinkingLevel)) {
          live.session.setThinkingLevel(patch.thinkingLevel as ThinkingLevel);
        }
        if (patch.compaction !== undefined) live.session.setAutoCompactionEnabled(patch.compaction);
      }
    } else {
      const conflict = () => new AgentConflictError("Cannot change mcpServers while a turn is running or waiting for approval");
      if (this.busy(id)) throw conflict();
      const reopen = await this.inOrder(id, async () => {
        if (this.require(id).archivedAt) throw new Error(`Agent ${id} is archived`);
        if (this.busy(id)) throw conflict();
        const wasOpen = Boolean(this.live.get(id) || this.opening.has(id));
        if (wasOpen) await this.close(id, "closed");
        this.applyPatch(record, patch, cwdChanged, nextMcp);
        return wasOpen;
      });
      if (reopen) await this.open(record, "refresh");
    }
    const updated = this.info(id);
    if (!updated) throw new Error(`Agent ${id} not found`);
    this.emit({ type: "updated", agentId: id });
    return updated;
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
    return this.inOrder(id, async () => {
      const record = this.require(id);
      if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
      this.lastActive.set(id, Date.now());
      const live = this.live.get(id) ?? (await this.open(record, "resume"));
      const result = await live.session.compact(instructions);
      return { summary: result.summary, tokensBefore: result.tokensBefore };
    });
  }

  /** Clears the session history and starts fresh on the next turn. */
  reset(id: string): Promise<void> {
    return this.inOrder(id, () => this.resetNow(id));
  }

  private async resetNow(id: string): Promise<void> {
    const record = this.require(id);
    if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
    this.cancelSlotWait(id);
    await this.close(id, "closed");
    await this.drainActiveRun(id);
    removeUnreferencedSessionFile(record.sessionFile, path.join(this.options.dataDir, "sessions"), this.agents.values(), record);
    record.sessionFile = null;
    record.outbox = [];
    record.activeTurn = null;
    this.timelines.delete(id);
    this.dispatchedOutbox.delete(id);
    this.slotQueue.delete(id);
    this.reservedTurns.delete(id);
    this.setStatus(record, "idle");
    this.resolveIdleWaiters(id);
    record.updatedAt = now();
    this.markDirty(id);
    this.flush();
    this.emit({ type: "updated", agentId: id });
  }

  /** Stops the agent's running turn (or queued slot wait), if any; the session stays open. */
  async abort(id: string): Promise<void> {
    const record = this.require(id);
    if (this.cancelSlotWait(id)) {
      const reserved = this.reservedTurns.get(id);
      this.reservedTurns.delete(id);
      const queued = this.slotQueue.get(id) ?? [];
      this.slotQueue.delete(id);
      const ids = queued.map((q) => q.outboxId).filter((v): v is string => Boolean(v));
      if (ids.length > 0) this.dropOutboxIds(record, ids);
      if (reserved) {
        const outcome: TurnOutcome = { kind: "canceled", reason: "interrupted" };
        this.note(`turn.end ${id} ${reserved} canceled (slot wait aborted)`);
        this.emit({ type: "turn.ended", agentId: id, turnId: reserved, outcome });
        this.fire("agent.turn.after", { agent: this.hookAgent(record), turnId: reserved, outcome });
      }
      this.afterRun(record);
      return;
    }
    const live = this.live.get(record.id);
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
    if (
      input.systemPrompt !== undefined &&
      (typeof input.systemPrompt !== "object" ||
        input.systemPrompt === null ||
        (input.systemPrompt.mode !== "replace" && input.systemPrompt.mode !== "append") ||
        typeof input.systemPrompt.text !== "string")
    ) {
      throw new AgentInputError('systemPrompt must be { mode: "replace" | "append", text: string }');
    }
    if (
      input.labels !== undefined &&
      (!input.labels || typeof input.labels !== "object" || Array.isArray(input.labels) ||
        Object.values(input.labels).some((v) => typeof v !== "string"))
    ) {
      throw new AgentInputError("labels must map names to strings");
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
      this.evictAgentRuntime(id);
      rmSync(path.join(this.agentsDir, `${id}.json`), { force: true });
      this.flush();
      this.note(`create ${id} failed: ${errorMessage(error)}`);
      throw error;
    }
    this.emit({ type: "created", agentId: id });
    this.setStatus(record, "idle");
    this.touch(record);
    this.fire("agent.create.after", { agent: this.hookAgent(record) });
    if (input.prompt) await this.send(id, input.prompt, {});
    const created = this.info(id);
    if (!created) throw new Error(`Agent ${id} was deleted during creation`);
    return created;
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

  // ---------------------------------------------------------------- Pi session lifecycle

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
    if (this.shuttingDown) throw new Error(`Host is shutting down; cannot open ${record.id}`);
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
    const base = opened.systemPromptBase === undefined ? request.systemPromptBase : opened.systemPromptBase;
    if (!isPromptBase(base)) {
      throw new Error(`systemPromptBase ${String(base)} for ${record.id} is not one of ${SYSTEM_PROMPT_BASES.join(", ")}`);
    }
    const waiting = new Map<string, (response: Json) => void>();
    const answered = new Map<string, Record<string, string>>();
    const skillPaths = [...new Set((opened.skillPaths ?? []).filter(Boolean))];
    const declaredMcp = this.mcpServers.get(record.id);
    const extensions = [
      ...(opened.extensions ?? []),
      ...(declaredMcp ? [mcpExtension(declaredMcp, this.options.dataDir, (line) => this.note(`agent ${record.id} ${line}`))] : []),
    ];
    const own = record.systemPrompt;
    const appended = [...(own?.mode === "append" ? [own.text] : []), ...(opened.appendSystemPrompt ?? [])].filter(
      (part) => part.length > 0,
    );
    const custom = this.options.defaultSystemPrompt;
    const basePrompt = base === "pi" ? undefined : custom && custom !== "pi" ? custom : DEFAULT_MINIMAL_SYSTEM_PROMPT;
    const loader = new DefaultResourceLoader({
      cwd: record.cwd,
      agentDir: path.join(this.options.dataDir, "agent"),
      ...(basePrompt !== undefined ? { systemPrompt: basePrompt } : {}),
      appendSystemPrompt: [],
      ...(own?.mode !== "replace" && appended.length > 0 ? { appendSystemPromptOverride: () => appended } : {}),
      noExtensions: true,
      noSkills: true,
      ...(skillPaths.length > 0 ? { additionalSkillPaths: skillPaths } : {}),
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      // Pimon's bridge runs first so its daemon-home guard and permission gate cannot be bypassed.
      extensionFactories: [(pi: ExtensionAPI) => this.bridge(pi, record, opened, base, waiting, answered), ...extensions],
    } as ConstructorParameters<typeof DefaultResourceLoader>[0]);
    await loader.reload();
    const sessionDir = path.join(this.options.dataDir, "sessions");
    const sessionManager =
      record.sessionFile && existsSync(record.sessionFile)
        ? SessionManager.open(record.sessionFile, sessionDir, record.cwd)
        : SessionManager.create(record.cwd, sessionDir);
    const settings = this.settingsOf(record);
    const thinking = THINKING_LEVEL_SET.has(record.thinkingOptionId ?? "")
      ? (record.thinkingOptionId as ThinkingLevel)
      : ((settings.thinkingLevel as ThinkingLevel | undefined) ?? this.options.thinkingLevel);
    const settingsManager = SettingsManager.inMemory(settings as never);
    const { session } = await createAgentSession({
      cwd: record.cwd,
      agentDir: path.join(this.options.dataDir, "agent"),
      model: this.options.resolveModel(record.model ?? ""),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      modelRuntime: this.options.modelRuntime,
      resourceLoader: loader,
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
    const bound = declaredMcp !== undefined;
    if (bound) {
      try {
        await session.bindExtensions({});
      } catch (error) {
        await disposeSession(session, bound);
        throw error;
      }
    }
    // Deleted, archived, or host shutting down while hooks and Pi set up: dispose immediately.
    if (this.shuttingDown || this.agents.get(record.id) !== record || record.archivedAt) {
      await disposeSession(session, bound);
      const why = this.shuttingDown ? "host shut down" : record.archivedAt ? "archived" : "deleted";
      throw new Error(`Agent ${record.id} was ${why} while its session opened`);
    }
    record.sessionFile = session.sessionFile ?? record.sessionFile;
    this.markDirty(record.id);
    const unsubscribe = session.subscribe((event) => this.onEvent(record, event));
    const live: Live = { session, unsubscribe, waiting, answered, ...(bound ? { bound } : {}) };
    this.live.set(record.id, live);
    this.sessionCwds.set(session.sessionId, record.cwd);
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
    answered: Map<string, Record<string, string>>,
  ): void {
    const pluginTools = new Map(opened.tools.map((tool) => [tool.name, tool]));
    // Nobody watches a background agent, so it gets no way to ask. `disabledTools` drops it via Pi's excludeTools.
    if (!record.background) {
      pi.registerTool({
        name: ASK_USER_TOOL,
        label: "Ask user",
        description:
          "Ask the user 1-4 questions and wait for the answers. Give each question a short unique header (the answer is keyed by it) and, optionally, options to choose from.",
        parameters: z.toJSONSchema(AskUserInput, { io: "input" }) as never,
        execute: async (toolCallId: string, params: unknown) => {
          const answers = answered.get(toolCallId);
          answered.delete(toolCallId);
          // Only the permission gate stores answers: without them the call was never answered (fail closed).
          if (!answers) throw new Error("The question was not answered.");
          return {
            content: [{ type: "text" as const, text: formatAnswers(AskUserInput.parse(params).questions, answers) }],
            details: { answers } as never,
          };
        },
      } as never);
      // A stored answer whose call never ran (aborted, or blocked by a later extension) must not linger.
      pi.on("tool_execution_end", (event) => void answered.delete(event.toolCallId));
    }
    for (const tool of opened.tools) {
      pi.registerTool({
        name: tool.name,
        label: tool.title ?? tool.name,
        description: tool.description,
        parameters: z.toJSONSchema(tool.input, { io: "input" }) as never,
        execute: async (_id: string, params: unknown, signal?: AbortSignal) => {
          const input = tool.input.parse(params);
          const result = await tool.execute(input, { agent: this.hookAgent(record), signal: signal ?? this.shutdownAbort.signal });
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
    if (own?.mode !== "replace" && (base === "none" || base === "provider")) {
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
      const question = event.toolName === ASK_USER_TOOL;
      let defaultDecision: "allow" | "deny" | "ask";
      if (question) {
        // Pi's schema check skips the refinements (unique headers): never put a malformed question to the person.
        const parsed = AskUserInput.safeParse(input);
        if (!parsed.success) {
          return { block: true, reason: `Invalid ${ASK_USER_TOOL} input: ${parsed.error.issues.map((i) => i.message).join("; ")}` };
        }
        // Only the person can answer: every mode asks, and a decide hook's `allow` is ignored below.
        defaultDecision = "ask";
      } else if (pluginTool) {
        if (decideHandlers.length === 0) return undefined;
        defaultDecision = "allow";
      } else {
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
      const baseReq = permissionRequestOf(`perm-${this.nextRequest++}`, event.toolName, input);
      const request: PermissionRequest = pluginTool
        ? { ...baseReq, title: pluginTool.title ?? baseReq.name, metadata: { ...(baseReq.metadata as object | undefined), source: "plugin" } }
        : baseReq;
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
          } else if (out.decision === "allow" && !forcedAsk && !question) {
            decision = "allow";
          }
        }
        if (decision === "allow") return undefined;
        if (decision === "deny") return { block: true, reason: denyMessage };
      }
      // Persist the incremented request counter only when a permission prompt is actually issued.
      this.indexDirty = true;
      // Read once: Pi's `ctx.signal` getter throws once the session is disposed.
      const signal = ctx.signal;
      const suspended = this.slots.suspendForPermission(record.id);
      const response = await this.ask(record, request, waiting, signal);
      const gone = () => Boolean(signal?.aborted || this.live.get(record.id)?.waiting !== waiting);
      if (suspended) {
        const resumed = await this.slots.resumeAfterPermission(record.id, signal, gone);
        if (!resumed) return { block: true, reason: "The turn was stopped." };
      } else if (gone()) {
        return { block: true, reason: "The turn was stopped." };
      }
      if (response.behavior === "allow") {
        // `answerPermission` stored the checked answers in `updatedInput`; `execute` picks them up by call id.
        const answers = (response.updatedInput as { answers?: Record<string, string> } | undefined)?.answers;
        if (question && answers) answered.set(event.toolCallId, answers);
        return undefined;
      }
      const fallback = question ? "The user dismissed the question." : "Denied.";
      const message = typeof response.message === "string" && response.message ? response.message : fallback;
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
        if (pending) {
          const resolution = { ...response, cancelled: true, reason: "aborted" };
          this.emit({ type: "permission.resolved", agentId: record.id, requestId: request.id, response: resolution });
          this.fire("agent.permission.after", { agent: this.hookAgent(record), requestId: request.id, resolution });
        }
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.set(request.id, finish);
      record.pendingPermissions.push(request);
      record.updatedAt = now();
      this.markDirty(record.id);
      this.flush();
      const configured = this.options.permissionTimeoutMs;
      const timeoutMs = typeof configured === "number" && Number.isFinite(configured) && configured > 0 ? Math.min(configured, MAX_TIMER_MS) : 0;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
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
    const request = record.pendingPermissions.find((p) => p.id === requestId);
    if (!resolve || !request) {
      throw new Error(`No pending request ${requestId} on ${id}`);
    }
    if (request.kind === "question" && response.behavior === "allow") {
      // Checked before the request leaves `pendingPermissions`: a bad answer keeps the question open.
      const answers = questionAnswers(request, response.updatedInput);
      if (!answers) {
        throw new AgentInputError(
          `Answer question ${requestId} with updatedInput: { answers: { <header>: <text> } } for at least one of its headers`,
        );
      }
      response = { ...response, updatedInput: { ...request.input, answers } };
    }
    record.pendingPermissions = record.pendingPermissions.filter((p) => p.id !== requestId);
    this.touch(record);
    this.note(`permission.resolved ${id} ${requestId} ${String(response.behavior)}`);
    resolve(response);
    this.emit({ type: "permission.resolved", agentId: id, requestId, response });
    this.fire("agent.permission.after", { agent: this.hookAgent(record), requestId, resolution: response });
  }

  // ---------------------------------------------------------------- sending and turn slots

  /** Sends to one agent are handled one at a time, in order. */
  send(id: string, text: string, options: SendOptions = {}): Promise<{ turnId?: string }> {
    return this.inOrder(id, () => this.sendNow(id, text, options));
  }

  /** Serializes lifecycle and send operations per agent. */
  private inOrder<T>(id: string, task: () => Promise<T>): Promise<T> {
    return this.agentMutex.run(id, task);
  }

  private dropOutboxIds(record: AgentRecord, ids: readonly string[]): boolean {
    if (!record.outbox?.length || ids.length === 0) return false;
    const drop = new Set(ids);
    const before = record.outbox.length;
    record.outbox = record.outbox.filter((entry) => !drop.has(entry.id));
    if (record.outbox.length === before) return false;
    this.markDirty(record.id);
    this.flush();
    return true;
  }

  private recordDispatchedOutbox(agentId: string, text: string, ids: string[]): void {
    if (ids.length === 0) return;
    const queue = this.dispatchedOutbox.get(agentId) ?? [];
    queue.push({ text, ids });
    this.dispatchedOutbox.set(agentId, queue);
  }

  private async sendNow(id: string, text: string, options: SendOptions): Promise<{ turnId?: string }> {
    const record = this.require(id);
    if (record.archivedAt) throw new Error(`Agent ${id} is archived`);
    const images = options.images?.length ? options.images.map((img) => ({ mimeType: img.mimeType, data: img.data })) : undefined;
    const piImages = images?.map((img) => ({ type: "image" as const, mimeType: img.mimeType, data: img.data }));
    const entry: OutboxEntry | undefined = options.redelivery
      ? undefined
      : { id: `msg-${this.nextJournal++}`, text, ...(images ? { images } : {}) };
    if (entry) {
      (record.outbox ??= []).push(entry);
      this.markDirty(id);
      this.indexDirty = true;
      this.flush();
    }
    const rollbackEntry = () => {
      if (entry) this.dropOutboxIds(record, [entry.id]);
    };
    this.lastActive.set(id, Date.now());
    let live = this.live.get(id);
    if (!live) {
      try {
        live = await this.open(record, "resume");
      } catch (error) {
        rollbackEntry();
        throw error;
      }
    }
    const behavior = options.activeTurnBehavior ?? "steer";
    this.note(`send ${id} ${behavior} ${text.slice(0, 60).replace(/\s+/g, " ")}`);
    try {
      if (live.session.isStreaming) {
        if (behavior === "interrupt") {
          await live.session.abort();
          await live.session.waitForIdle();
        } else if (behavior === "queue") {
          if (entry) this.recordDispatchedOutbox(id, text, [entry.id]);
          await live.session.followUp(text, piImages);
          return {};
        } else {
          if (entry) this.recordDispatchedOutbox(id, text, [entry.id]);
          await live.session.steer(text, piImages);
          return {};
        }
      }
      const settling = this.activeRuns.get(id);
      if (settling) {
        await settling;
        if (live.session.isStreaming) {
          if (entry) this.recordDispatchedOutbox(id, text, [entry.id]);
          await live.session.followUp(text, piImages);
          return {};
        }
      }
      // Already waiting for a slot: this message joins the prompt that starts when it comes.
      const queued = this.slotQueue.get(id);
      if (queued) {
        queued.push({ text, ...(images ? { images } : {}), ...(entry ? { outboxId: entry.id } : {}) });
        const turnId = this.reservedTurns.get(id);
        return turnId ? { turnId } : {};
      }
      this.setStatus(record, "running");
      this.touch(record);
      if (this.slots.enabled && !this.slots.has(id)) {
        this.slotQueue.set(id, [{ text, ...(images ? { images } : {}), ...(entry ? { outboxId: entry.id } : {}) }]);
        const turnId = this.reserveTurn(id);
        const waitAbort = new AbortController();
        this.slotWaitAborts.set(id, waitAbort);
        this.note(`slot wait ${id}`);
        void this.slots.semaphore!.acquire(waitAbort.signal).then(async (acquired) => {
          if (this.slotWaitAborts.get(id) === waitAbort) this.slotWaitAborts.delete(id);
          if (!acquired) return;
          const entries = this.slotQueue.get(id) ?? [];
          this.slotQueue.delete(id);
          if (this.shuttingDown || record.archivedAt || entries.length === 0 || this.agents.get(id) !== record) {
            this.slots.semaphore!.release();
            this.afterRun(record);
            return;
          }
          this.slots.claimAcquired(id);
          try {
            const current = this.live.get(id) ?? (await this.open(record, "resume"));
            const combinedImages = entries.flatMap((e) => e.images ?? []);
            const texts = entries.map((e) => e.text);
            const outboxIds = entries.map((e) => e.outboxId).filter((v): v is string => Boolean(v));
            await this.startRun(
              record,
              current,
              texts.join("\n\n"),
              combinedImages.length ? combinedImages : undefined,
              texts,
              outboxIds,
            );
          } catch (error) {
            this.note(`${id} could not start its queued run: ${errorMessage(error)}`);
            const reserved = this.reservedTurns.get(id);
            if (reserved) {
              this.reservedTurns.delete(id);
              const outboxIds = entries.map((e) => e.outboxId).filter((v): v is string => Boolean(v));
              this.failUnstarted(record, reserved, authHint(errorMessage(error)), entries.map((e) => e.text), outboxIds);
            }
            this.afterRun(record);
          }
        });
        return { turnId };
      }
      const turnId = await this.startRun(record, live, text, images, [text], entry ? [entry.id] : []);
      return turnId ? { turnId } : {};
    } catch (error) {
      rollbackEntry();
      throw error;
    }
  }

  private cancelSlotWait(id: string): boolean {
    const controller = this.slotWaitAborts.get(id);
    if (!controller) return false;
    this.slotWaitAborts.delete(id);
    controller.abort();
    return true;
  }

  /** Takes the next turn id now; the next `agent_start` of this agent uses it. */
  private reserveTurn(id: string): string {
    const turnId = `turn-${this.nextTurn++}`;
    this.indexDirty = true;
    this.reservedTurns.set(id, turnId);
    return turnId;
  }

  /**
   * Starts a Pi prompt and returns the turn id it runs under, or `undefined` if folded into a
   * running turn via `followUp`. `parts` / `outboxIds` identify the messages joined into `text`.
   */
  private async startRun(
    record: AgentRecord,
    live: Live,
    text: string,
    images?: ImageAttachment[],
    parts = [text],
    outboxIds: string[] = [],
  ): Promise<string | undefined> {
    const previous = this.activeRuns.get(record.id);
    if (previous) await previous;
    const piImages = images?.map((img) => ({ type: "image" as const, mimeType: img.mimeType, data: img.data }));
    if (live.session.isStreaming) {
      if (outboxIds.length > 0) this.recordDispatchedOutbox(record.id, text, outboxIds);
      await live.session.followUp(text, piImages);
      return undefined;
    }
    const turnId = this.reservedTurns.get(record.id) ?? this.reserveTurn(record.id);
    if (outboxIds.length > 0) this.recordDispatchedOutbox(record.id, text, outboxIds);
    const run = live.session
      .prompt(text, piImages ? { images: piImages } : undefined)
      .catch((error: unknown) => {
        const message = authHint(errorMessage(error));
        this.note(`${record.id} prompt failed: ${message}`);
        if (this.reservedTurns.get(record.id) === turnId) {
          this.reservedTurns.delete(record.id);
          this.failUnstarted(record, turnId, message, parts, outboxIds);
        }
      })
      .finally(() => this.afterRun(record));
    this.activeRuns.set(record.id, run);
    return turnId;
  }

  /**
   * Ends a turn that never started (its prompt was refused) as failed, as `agent_end` would, and
   * drops its messages from the outbox so they are not replayed endlessly on restart.
   */
  private failUnstarted(record: AgentRecord, turnId: string, message: string, texts: string[], outboxIds: string[] = []): void {
    if (this.agents.get(record.id) !== record) return;
    if (outboxIds.length > 0) {
      const drop = new Set(outboxIds);
      if (record.outbox?.length) {
        const before = record.outbox.length;
        record.outbox = record.outbox.filter((entry) => !drop.has(entry.id));
        if (record.outbox.length !== before) this.markDirty(record.id);
      }
      const dispatched = this.dispatchedOutbox.get(record.id);
      if (dispatched?.length) {
        const rest = dispatched.filter((d) => !d.ids.some((id) => drop.has(id)));
        if (rest.length) this.dispatchedOutbox.set(record.id, rest);
        else this.dispatchedOutbox.delete(record.id);
      }
    } else {
      for (const text of texts) {
        const at = record.outbox?.findIndex((entry) => entry.text === text) ?? -1;
        if (at < 0) continue;
        record.outbox = record.outbox!.filter((_, i) => i !== at);
        this.markDirty(record.id);
      }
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
    this.slots.release(record.id);
    // A message waiting for a slot keeps the agent "running" until its run starts.
    if (this.slotQueue.has(record.id)) return;
    this.reservedTurns.delete(record.id);
    if (record.status === "running") this.setStatus(record, "idle");
    this.touch(record);
    this.resolveIdleWaiters(record.id);
  }

  private resolveIdleWaiters(id: string): void {
    for (const waiter of this.idleWaiters.get(id) ?? []) waiter.resolve();
    this.idleWaiters.delete(id);
  }

  /** Turn slots in use (with `maxRunningTurns`). */
  slotsInUse(): number {
    return this.slots.inUse;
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

  // ---------------------------------------------------------------- Pi event translation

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
        // Written immediately: after a crash this is how the host knows the turn did not finish.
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
          // Pi appends the message to the session JSONL synchronously right after emitting `message_end`:
          // defer outbox removal to a microtask so the message is persisted in the JSONL before we drop it.
          const matchedIds = this.consumeDispatchedOutbox(record.id, text);
          queueMicrotask(() => {
            if (this.agents.get(record.id) !== record || !record.outbox?.length) return;
            if (matchedIds.length > 0) {
              this.dropOutboxIds(record, matchedIds);
            } else {
              // Fallback for redelivered or externally injected outbox entries: remove exactly one exact-text match.
              const at = record.outbox.findIndex((entry) => entry.text === text);
              if (at >= 0) {
                record.outbox = record.outbox.filter((_, i) => i !== at);
                this.markDirty(record.id);
                this.flush();
              }
            }
          });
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
        if (this.eventListeners.size > 0) {
          this.emit({
            type: "tool.start",
            agentId: record.id,
            turnId: record.activeTurn?.turnId ?? null,
            callId: start.toolCallId ?? "",
            toolName: start.toolName,
            args: structuredClone(start.args ?? {}),
          });
        }
        break;
      }
      case "tool_execution_end": {
        if (this.eventListeners.size === 0) break;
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
        // Pi emits `agent_end` with `willRetry: true` before automatic 429/5xx retries: do not end the turn prematurely.
        if ((event as { willRetry?: boolean }).willRetry === true) break;
        const turnId = record.activeTurn?.turnId ?? null;
        const messages = (event as { messages?: Array<{ role?: string; stopReason?: string; errorMessage?: string }> }).messages ?? [];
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

  private consumeDispatchedOutbox(agentId: string, text: string): string[] {
    const queue = this.dispatchedOutbox.get(agentId);
    if (!queue?.length) return [];
    const idx = queue.findIndex((item) => item.text === text);
    if (idx < 0) return [];
    const [matched] = queue.splice(idx, 1);
    if (queue.length === 0) this.dispatchedOutbox.delete(agentId);
    return matched!.ids;
  }

  private addTimeline(record: AgentRecord, item: Json): void {
    const entry: TimelineEntry = { turnId: record.activeTurn?.turnId ?? null, item };
    const list = this.timelines.get(record.id) ?? [];
    list.push(entry);
    if (list.length > TIMELINE_LIMIT) list.splice(0, list.length - TIMELINE_LIMIT);
    this.timelines.set(record.id, list);
    this.markDirty(record.id);
    this.emit({ type: "timeline", agentId: record.id, turnId: entry.turnId, item });
  }

  /** The entries of the agent's latest turn. */
  private tailTurn(id: string): TimelineEntry[] {
    const list = this.timelines.get(id) ?? [];
    const lastTurn = list.findLast((entry) => entry.turnId !== null)?.turnId ?? null;
    return lastTurn ? list.filter((entry) => entry.turnId === lastTurn) : list.slice(-1);
  }

  // ---------------------------------------------------------------- archive, delete, close, prune, shutdown

  archive(id: string): Promise<{ archivedAt: string }> {
    return this.inOrder(id, () => this.archiveNow(id));
  }

  private async archiveNow(id: string): Promise<{ archivedAt: string }> {
    const record = this.require(id);
    if (record.archivedAt) return { archivedAt: record.archivedAt };
    record.archivedAt = now();
    this.cancelSlotWait(id);
    await this.close(id, "archived");
    this.setStatus(record, "closed");
    this.evictAgentRuntime(id, { keepDirty: true });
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
    return this.inOrder(id, () => this.deleteNow(id));
  }

  private async deleteNow(id: string): Promise<{ deleted: boolean }> {
    const record = this.agents.get(id);
    if (!record) return { deleted: false };
    this.cancelSlotWait(id);
    await this.close(id, "deleted");
    this.setStatus(record, "closed");
    // Can throw (e.g. a locked file on Windows): the agent then stays and the caller may retry.
    rmSync(path.join(this.agentsDir, `${id}.json`), { force: true, maxRetries: 5, retryDelay: 50 });
    const agent = this.hookAgent(record);
    this.agents.delete(id);
    this.evictAgentRuntime(id);
    this.interrupted = this.interrupted.filter((t) => t.id !== id);
    this.indexDirty = true;
    this.flush();
    await this.drainActiveRun(id);
    this.slots.release(id);
    try {
      removeUnreferencedSessionFile(record.sessionFile, path.join(this.options.dataDir, "sessions"), this.agents.values());
    } catch (error) {
      this.note(`delete ${id}: session file left behind (${errorMessage(error)})`);
    }
    this.note(`delete ${id}`);
    this.emit({ type: "deleted", agentId: id });
    this.fire("agent.delete.after", { agent });
    return { deleted: true };
  }

  private async drainActiveRun(id: string): Promise<void> {
    const run = this.activeRuns.get(id);
    if (!run) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, DELETE_DRAIN_MS)))]);
    clearTimeout(timer);
  }

  /** Clears all transient per-agent maps in one place so archive/delete/prune/rollback never drift. */
  private evictAgentRuntime(id: string, options?: { keepDirty?: boolean }): void {
    if (!options?.keepDirty) this.dirtyAgents.delete(id);
    this.timelines.delete(id);
    this.extraTools.delete(id);
    this.extraExtensions.delete(id);
    this.mcpServers.delete(id);
    this.lastActive.delete(id);
    this.slotQueue.delete(id);
    this.dispatchedOutbox.delete(id);
    this.reservedTurns.delete(id);
    this.slots.release(id);
    this.resolveIdleWaiters(id);
  }

  /** Stops the agent's session; pending requests end as denied. */
  private async close(id: string, reason: CloseReason): Promise<void> {
    const terminal = reason !== "closed";
    // For non-terminal close, let an in-flight open finish before closing it; archive/delete let
    // `openNow` dispose its own session so a slow `agent.open.before` hook never hangs them.
    if (!terminal) await this.opening.get(id)?.catch(() => undefined);
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    this.sessionCwds.delete(live.session.sessionId);
    this.sessionPromptBases.delete(live.session.sessionId);
    const record = this.require(id);
    const message =
      reason === "archived" ? "The agent was archived." : reason === "deleted" ? "The agent was deleted." : "The session closed.";
    const pendingEntries = [...live.waiting.entries()];
    // Clear `pendingPermissions` BEFORE emitting `permission.resolved` so listeners reading `host.info(id)` see consistent state.
    record.pendingPermissions = [];
    this.markDirty(id);
    for (const [requestId, resolve] of pendingEntries) {
      const response = { behavior: "deny" as const, message };
      resolve(response);
      const resolution = { ...response, cancelled: true, reason };
      this.emit({ type: "permission.resolved", agentId: id, requestId, response: resolution });
      this.fire("agent.permission.after", { agent: this.hookAgent(record), requestId, resolution });
    }
    if (live.session.isStreaming) await live.session.abort().catch(() => undefined);
    live.unsubscribe();
    await disposeSession(live.session, Boolean(live.bound));
    if (!terminal) {
      this.emit({ type: "closed", agentId: id });
      this.fire("agent.close.after", { agent: this.hookAgent(record) });
    }
  }

  /** A turn runs, compacts, opens, waits for approval or for a slot: closing the session now would cut it. */
  private busy(id: string): boolean {
    const record = this.require(id);
    const live = this.live.get(id);
    const isCompacting = Boolean((live?.session as { isCompacting?: boolean } | undefined)?.isCompacting);
    return (
      Boolean(live?.session.isStreaming) ||
      isCompacting ||
      this.opening.has(id) ||
      record.status === "running" ||
      record.pendingPermissions.length > 0 ||
      this.slotQueue.has(id) ||
      this.slots.has(id) ||
      this.activeRuns.has(id)
    );
  }

  /** Closes sessions idle longer than `idleCloseMs`; the record stays and reopens on the next send. */
  async closeIdle(): Promise<string[]> {
    const limit = this.options.idleCloseMs ?? 0;
    if (limit <= 0) return [];
    const closed: string[] = [];
    for (const id of [...this.live.keys()]) {
      const record = this.agents.get(id);
      if (!record || this.busy(id)) continue;
      if (Date.now() - (this.lastActive.get(id) ?? 0) < limit) continue;
      const didClose = await this.inOrder(id, async () => {
        const current = this.agents.get(id);
        if (!current || !this.live.has(id) || this.busy(id)) return false;
        if (Date.now() - (this.lastActive.get(id) ?? 0) < limit) return false;
        await this.close(id, "closed");
        this.lastActive.delete(id);
        this.setStatus(current, "closed");
        this.touch(current);
        this.note(`idle-close ${id}`);
        return true;
      });
      if (didClose) closed.push(id);
    }
    return closed;
  }

  /**
   * Drops archived agents older than `archivedRetentionMs` and the oldest past `maxArchivedAgents`,
   * along with their state and session files. Never drops an agent that is still open, has an
   * outbox, is referenced by a pending journal entry or interrupted turn, or is an ancestor of an
   * active or referenced agent.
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
    // Pre-compute sessionFile reference counts in O(A) so pruning does not scan all agents per item.
    const sessionRefCounts = new Map<string, number>();
    for (const a of this.agents.values()) {
      if (a.sessionFile) sessionRefCounts.set(a.sessionFile, (sessionRefCounts.get(a.sessionFile) ?? 0) + 1);
    }
    const sessionsDir = path.join(this.options.dataDir, "sessions");
    const pruned: string[] = [];
    for (const record of archived) {
      const expired = maxAge > 0 && nowMs - Date.parse(record.archivedAt!) > maxAge;
      if (!expired && excess <= 0) break;
      if (
        record.status !== "closed" ||
        this.live.has(record.id) ||
        record.outbox?.length ||
        referenced.has(record.id) ||
        this.activeRuns.has(record.id) ||
        this.slotQueue.has(record.id) ||
        this.slots.has(record.id)
      ) {
        continue;
      }
      rmSync(path.join(this.agentsDir, `${record.id}.json`), { force: true, maxRetries: 5, retryDelay: 50 });
      if (record.sessionFile) {
        const count = (sessionRefCounts.get(record.sessionFile) ?? 1) - 1;
        sessionRefCounts.set(record.sessionFile, count);
        if (count <= 0) {
          removeUnreferencedSessionFile(record.sessionFile, sessionsDir, [], record);
        }
      }
      this.agents.delete(record.id);
      this.evictAgentRuntime(record.id);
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

  /** Host shutdown: cancels queued waits, drains in-flight opens, closes all sessions, flushes state. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownAbort.abort();
    clearInterval(this.idleSweep);
    clearInterval(this.pruneTimer);
    clearTimeout(this.saveTimer);
    clearTimeout(this.retrySaveTimer);
    this.saveTimer = undefined;
    this.retrySaveTimer = undefined;
    for (const id of [...this.slotWaitAborts.keys()]) this.cancelSlotWait(id);
    // Drain in-flight opens (bounded) so sessions finishing setup are disposed instead of leaking MCP servers.
    if (this.opening.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.opening.values()]),
        new Promise((resolve) => (timer = setTimeout(resolve, SHUTDOWN_OPEN_DRAIN_MS))),
      ]);
      clearTimeout(timer);
    }
    await Promise.allSettled(
      [...this.live.keys()].map(async (id) => {
        const record = this.agents.get(id);
        await this.close(id, "closed");
        if (record && record.status !== "closed") this.setStatus(record, "idle");
      }),
    );
    this.flush();
  }

  // ---------------------------------------------------------------- persistence

  private markDirty(id: string): void {
    this.dirtyAgents.add(id);
  }

  /** Coalesces writes; `shutdown` flushes. A kill -9 may lose up to `SAVE_DELAY_MS` of non-critical updates. */
  private save(): void {
    if (this.saveTimer || this.shuttingDown) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      try {
        this.flush();
      } catch (error) {
        this.note(`save failed: ${errorMessage(error)}; retrying`);
        clearTimeout(this.retrySaveTimer);
        this.retrySaveTimer = setTimeout(() => {
          this.retrySaveTimer = undefined;
          this.save();
        }, SAVE_RETRY_MS);
        this.retrySaveTimer.unref?.();
      }
    }, SAVE_DELAY_MS);
  }

  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const out = flushHostState({
      stateDir: this.stateDir,
      agentsDir: this.agentsDir,
      counters: {
        nextId: this.nextId,
        nextTurn: this.nextTurn,
        nextRequest: this.nextRequest,
        nextJournal: this.nextJournal,
      },
      workspaces: this.workspaces,
      journal: this.journal,
      interrupted: this.interrupted,
      agents: this.agents,
      timelines: this.timelines,
      dirtyAgents: this.dirtyAgents,
      indexDirty: this.indexDirty,
    });
    this.indexDirty = out.indexDirty;
  }

  /** Records survive a restart; sessions reopen lazily, a turn that was running is over. */
  private load(): void {
    const loaded = loadHostState(this.options.dataDir, (line) => this.note(line));
    this.nextId = loaded.counters.nextId;
    this.nextTurn = loaded.counters.nextTurn;
    this.nextRequest = loaded.counters.nextRequest;
    this.nextJournal = loaded.counters.nextJournal;
    for (const [k, v] of loaded.workspaces) this.workspaces.set(k, v);
    this.journal = loaded.journal;
    this.interrupted = loaded.interrupted;
    this.orphanedPermissions = loaded.orphanedPermissions;
    for (const [id, agent] of loaded.agents) this.agents.set(id, agent);
    for (const [id, entries] of loaded.timelines) this.timelines.set(id, entries);
    for (const id of loaded.dirtyAgents) this.dirtyAgents.add(id);
    this.indexDirty = loaded.indexDirty;
    if (loaded.needsImmediateFlush) this.flush();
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
