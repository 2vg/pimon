// Durable host state persistence: state/index.json and state/agents/<id>.json.
// Extracted behind a clean boundary so storage format or backend can evolve without touching turn orchestration.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import type { ImageAttachment, SystemPromptBase, TimelineEntry } from "../sdk/plugin.ts";
import { errorMessage } from "../shared/errors.ts";
import { stripBom, writeAtomicFile } from "../shared/fs.ts";
import type { Json, PermissionRequest } from "./tool-requests.ts";

export interface OutboxEntry {
  id: string;
  text: string;
  images?: ImageAttachment[];
}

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
   * Written before delivery, dropped once the message is persisted; re-sent after a crash.
   */
  outbox?: OutboxEntry[];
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

export interface JournalEntry {
  id: string;
  name: string;
  payload: unknown;
  /** Deliveries started so far (absent in journals written before it existed: 1). */
  attempts?: number;
}

export interface Interrupted {
  id: string;
  turnId: string | null;
  waitingOn: string[];
}

export interface OrphanedPermission {
  agentId: string;
  requestId: string;
}

export interface HostStateCounters {
  nextId: number;
  nextTurn: number;
  nextRequest: number;
  nextJournal: number;
}

export interface LoadedHostState {
  counters: HostStateCounters;
  agents: Map<string, AgentRecord>;
  timelines: Map<string, TimelineEntry[]>;
  workspaces: Map<string, string>;
  journal: JournalEntry[];
  interrupted: Interrupted[];
  /** Pending permissions cleared on restart so `recover()` can notify listeners/hooks. */
  orphanedPermissions: OrphanedPermission[];
  dirtyAgents: Set<string>;
  indexDirty: boolean;
  needsImmediateFlush: boolean;
}

/**
 * Writes `text` atomically (sibling temp file, fsync, Windows EPERM/EBUSY/EACCES retry, rename).
 * Re-exported from `host/pi-agent-host.ts` for backwards compatibility with existing callers/tests.
 */
export function writeAtomic(file: string, text: string): void {
  writeAtomicFile(file, text, { fsync: true });
}

function numericSuffix(id: string | null | undefined, prefix: string): number | null {
  if (typeof id !== "string" || !id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  if (!/^\d+$/.test(rest)) return null;
  const n = Number(rest);
  return Number.isSafeInteger(n) ? n : null;
}

function raiseCounter(current: number, id: string | null | undefined, prefix: string): number {
  const n = numericSuffix(id, prefix);
  return n !== null && n >= current ? n + 1 : current;
}

/** Reads a state JSON file; moves corrupt JSON aside to `<file>.<ms>.corrupt` instead of crashing startup. */
function readState(file: string, note: (line: string) => void): unknown {
  const text = stripBom(readFileSync(file, "utf8"));
  try {
    return JSON.parse(text);
  } catch (error) {
    const aside = `${file}.${Date.now()}.corrupt`;
    renameSync(file, aside);
    note(`state: ${file} is not valid JSON (${errorMessage(error)}); moved to ${aside}`);
    return undefined;
  }
}

/** Loads persisted host state from `dataDir`, normalizing records and raising all monotonic counters. */
export function loadHostState(dataDir: string, note: (line: string) => void): LoadedHostState {
  const stateDir = path.join(dataDir, "state");
  const agentsDir = path.join(stateDir, "agents");
  const legacy = path.join(dataDir, "agents.json");
  const indexFile = path.join(stateDir, "index.json");

  const result: LoadedHostState = {
    counters: { nextId: 1, nextTurn: 1, nextRequest: 1, nextJournal: 1 },
    agents: new Map(),
    timelines: new Map(),
    workspaces: new Map(),
    journal: [],
    interrupted: [],
    orphanedPermissions: [],
    dirtyAgents: new Set(),
    indexDirty: true,
    needsImmediateFlush: false,
  };

  let index: Record<string, unknown> | undefined;
  let agents: AgentRecord[] = [];
  let timelines: Record<string, TimelineEntry[]> = {};
  let migrated = false;
  let rebuiltIndex = false;

  const agentFiles = existsSync(agentsDir) ? readdirSync(agentsDir).filter((name) => name.endsWith(".json")) : [];

  if (existsSync(indexFile) || agentFiles.length > 0) {
    if (existsSync(indexFile)) {
      const parsed = readState(indexFile, note);
      const validCounter = (v: unknown) => Number.isInteger(v) && (v as number) >= 1;
      const rec = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
      const journalValid = rec?.nextJournal === undefined || validCounter(rec.nextJournal);
      if (parsed !== undefined && !(rec && validCounter(rec.nextId) && validCounter(rec.nextTurn) && validCounter(rec.nextRequest) && journalValid)) {
        const aside = `${indexFile}.${Date.now()}.corrupt`;
        renameSync(indexFile, aside);
        note(`state: ${indexFile} is not a valid index; moved to ${aside}`);
      } else {
        index = rec;
      }
    } else {
      note(`state: ${indexFile} is missing; rebuilding it from ${agentFiles.length} agent file(s)`);
    }
    if (index === undefined) {
      // Counters lost: start them past anything an earlier run can have handed out (epoch ms),
      // so no agent (also a deleted one's), turn, request or hook id is ever reused.
      const fresh = Date.now();
      index = { nextId: fresh, nextTurn: fresh, nextRequest: fresh, nextJournal: fresh };
      result.indexDirty = true;
      rebuiltIndex = true;
    }
    for (const name of agentFiles) {
      const state = readState(path.join(agentsDir, name), note) as { record?: AgentRecord; timeline?: TimelineEntry[] } | undefined;
      if (!state?.record?.id) continue;
      agents.push(state.record);
      timelines[state.record.id] = Array.isArray(state.timeline) ? state.timeline : [];
    }
  } else if (existsSync(legacy)) {
    const parsed = readState(legacy, note) as Record<string, unknown> | undefined;
    if (!parsed || !Array.isArray(parsed.agents)) return result;
    index = parsed;
    agents = parsed.agents as AgentRecord[];
    timelines = (parsed.timelines as Record<string, TimelineEntry[]> | undefined) ?? {};
    renameSync(legacy, `${legacy}.migrated`);
    migrated = true;
  } else {
    return result;
  }

  let nextId = Number(index.nextId) || 1;
  let nextTurn = Number(index.nextTurn) || 1;
  let nextRequest = Number(index.nextRequest) || 1;
  let nextJournal = Number(index.nextJournal) || 1;

  for (const [id, cwd] of Object.entries((index.workspaces ?? {}) as Record<string, string>)) {
    if (typeof cwd === "string") result.workspaces.set(id, cwd);
  }
  result.journal = Array.isArray(index.journal) ? (index.journal as JournalEntry[]) : [];
  result.interrupted = Array.isArray(index.interrupted) ? (index.interrupted as Interrupted[]) : [];

  for (const entry of result.journal) {
    nextJournal = raiseCounter(nextJournal, entry?.id, "hook-");
  }
  for (const turn of result.interrupted) {
    nextTurn = raiseCounter(nextTurn, turn?.turnId, "turn-");
  }

  for (const agent of agents) {
    const before = JSON.stringify(agent);
    // Normalize optional/missing fields so partially written or hand-edited files never crash load().
    agent.thinkingOptionId ??= null;
    agent.parentId = agent.parentId || null;
    if (!agent.labels || typeof agent.labels !== "object" || Array.isArray(agent.labels)) agent.labels = {};
    if (!agent.metadata || typeof agent.metadata !== "object" || Array.isArray(agent.metadata)) agent.metadata = {};
    if (!Array.isArray(agent.pendingPermissions)) agent.pendingPermissions = [];

    // Raise every monotonic counter above any ID present in the agent file (the file may be ahead of index.json).
    nextId = raiseCounter(nextId, agent.id, "agent-");
    nextTurn = raiseCounter(nextTurn, agent.activeTurn?.turnId, "turn-");
    for (const perm of agent.pendingPermissions) {
      nextRequest = raiseCounter(nextRequest, perm?.id, "perm-");
    }
    for (const msg of agent.outbox ?? []) {
      nextJournal = raiseCounter(nextJournal, msg?.id, "msg-");
    }
    for (const entry of timelines[agent.id] ?? []) {
      nextTurn = raiseCounter(nextTurn, entry?.turnId, "turn-");
    }

    if (!agent.archivedAt && (agent.activeTurn || agent.status === "running")) {
      result.interrupted = result.interrupted.filter((t) => t.id !== agent.id);
      result.interrupted.push({
        id: agent.id,
        turnId: agent.activeTurn?.turnId ?? null,
        waitingOn: agent.pendingPermissions.map((p) => p.title || p.name),
      });
    }
    if (!agent.archivedAt && agent.pendingPermissions.length > 0) {
      for (const perm of agent.pendingPermissions) {
        if (perm?.id) result.orphanedPermissions.push({ agentId: agent.id, requestId: perm.id });
      }
    }
    // Sessions are not open after a start; they open on the next send.
    agent.status = "closed";
    agent.activeTurn = null;
    agent.pendingPermissions = [];
    result.agents.set(agent.id, agent);
    if (migrated || JSON.stringify(agent) !== before) result.dirtyAgents.add(agent.id);
  }

  for (const [id, entries] of Object.entries(timelines)) {
    if (result.agents.has(id) && !result.agents.get(id)!.archivedAt) result.timelines.set(id, entries);
  }

  result.counters = { nextId, nextTurn, nextRequest, nextJournal };
  result.needsImmediateFlush = migrated || rebuiltIndex;
  return result;
}

/** Ensures state directories exist once at startup. */
export function prepareStateDirs(dataDir: string): string {
  const agentsDir = path.join(dataDir, "state", "agents");
  mkdirSync(agentsDir, { recursive: true });
  return agentsDir;
}

/** Flushes dirty index and agent files atomically (index first for crash-only ordering). */
export function flushHostState(params: {
  stateDir: string;
  agentsDir: string;
  counters: HostStateCounters;
  workspaces: Map<string, string>;
  journal: JournalEntry[];
  interrupted: Interrupted[];
  agents: Map<string, AgentRecord>;
  timelines: Map<string, TimelineEntry[]>;
  dirtyAgents: Set<string>;
  indexDirty: boolean;
}): { indexDirty: boolean } {
  let { indexDirty } = params;
  // The index first: a crash between the two writes must never leave an agent file ahead of the
  // index's `interrupted`/journal; an index ahead of an agent file is safe (load() raises counters).
  if (indexDirty) {
    writeAtomic(
      path.join(params.stateDir, "index.json"),
      JSON.stringify({
        version: 2,
        nextId: params.counters.nextId,
        nextTurn: params.counters.nextTurn,
        nextRequest: params.counters.nextRequest,
        nextJournal: params.counters.nextJournal,
        workspaces: Object.fromEntries(params.workspaces),
        journal: params.journal,
        interrupted: params.interrupted,
      }),
    );
    indexDirty = false;
  }
  for (const id of [...params.dirtyAgents]) {
    const record = params.agents.get(id);
    // Removed from dirtyAgents only once written: a failed write is retried by the next flush.
    if (record) {
      writeAtomic(
        path.join(params.agentsDir, `${id}.json`),
        JSON.stringify({ record, timeline: params.timelines.get(id) ?? [] }),
      );
    }
    params.dirtyAgents.delete(id);
  }
  return { indexDirty };
}
