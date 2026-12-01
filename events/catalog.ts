// Every topic Core itself publishes on the event bus, with its payload. Types only: nothing here
// runs, it documents `events/` and `daemon/` (`docs/reference/events.md` is generated from it).
// `<x>` in a topic is a placeholder level; the payload is what `BusEvent.payload` holds.
import type { JsonValue } from "./bus.ts";

/** Fields every `agent/*` event carries, as in `AgentInfo`. Background agents publish no `agent/*` events. */
export interface AgentEventBase {
  agentId: string;
  title: string | null;
  workspaceId: string | null;
  parentId: string | null;
  labels: Record<string, string>;
  provider: string;
  cwd: string;
  /** The rule (`rule id` or `schedule:<key>`) whose wake-up the agent is acting under, if any. */
  wokenBy?: string;
}

/** Fields of the `bus/rule/*` reports: the rule and the event it was handling. */
export interface RuleReportBase {
  ruleId: string;
  /** The event the rule was handling. */
  eventId: string;
  /** That event's topic. */
  eventTopic: string;
}

/** Core bus topics and their payloads. Topics under `CORE_RESERVED_TOPICS` cannot be published by agents. */
export interface CoreEventMap {
  /** An agent was created and its first session opened. */
  "agent/created": AgentEventBase;
  /** An agent was archived. */
  "agent/archived": AgentEventBase & { archivedAt: string | null };
  /** An agent was deleted for good. */
  "agent/deleted": AgentEventBase;
  /** A turn started. */
  "agent/turn/started": AgentEventBase & { turnId: string };
  /** A turn ended normally. `turnId` is null for a turn the daemon died in before it had an id. */
  "agent/turn/completed": AgentEventBase & { turnId: string | null; outcome: { kind: "completed" } };
  /** A turn ended with an error. */
  "agent/turn/failed": AgentEventBase & { turnId: string | null; outcome: { kind: "failed"; error: { message: string } } };
  /** A turn was canceled; `outcome.reason` says why. */
  "agent/turn/canceled": AgentEventBase & { turnId: string | null; outcome: { kind: "canceled"; reason: string } };
  /** A tool call is waiting for a permission answer, or (`kind: "question"`) for the person's answers. */
  "agent/permission/requested": AgentEventBase & { requestId: string; kind: "tool" | "question" };

  /** `rules.json` and the agents' rule files were (re)loaded. */
  "bus/rules/loaded": { rules: number; timers: number };
  /** A rule file failed to load; the previous rules stay in force. */
  "bus/rules/invalid": { message: string };
  /** A rule matched but hit its `maxPerHour` limit and did not fire. */
  "bus/rule/suppressed": RuleReportBase & { reason: "maxPerHour" };
  /** A rule action threw; the rule's remaining actions were skipped. */
  "bus/rule/failed": RuleReportBase & { action: "publish" | "state.set" | "agent.send"; message: string };

  /** A shared state key changed (`EventApi.state.set`, a rule's `state.set`). Null means unset. */
  "state/<key>": { key: string; value: JsonValue; previous: JsonValue };

  /** A `rules.json` timer fired. */
  "timer/<id>": { id: string; firedAt: string };

  /** A schedule fired; an agent's schedule publishes `schedule/<id>@<owner>`. Trust `owner`, or `agent` for an agent's. */
  "schedule/<id>": { id: string; owner: string | null; scheduled: string; late: boolean; task?: string };
  /** A schedule's wake-up of its owner failed. `key` is `<id>` or `<id>@<owner>`. */
  "schedule/failed": { key: string; message: string };

  /** A source started. `key` is `<type>/<name>`. */
  "source/started": { key: string };
  /** A source (or `sources.json` itself, key `sources.json`) failed to start. */
  "source/failed": { key: string; message: string };
  /** The built-in webhook source received a POST at `/hook/<name>`. Trust `external`. */
  "webhook/<name>": {
    /** The parsed JSON body, or the raw text when it is not JSON. */
    body: JsonValue;
    headers: { contentType: string | null; userAgent: string | null; githubEvent: string | null };
  };

  /**
   * An event bridged from a peer daemon (`bridgeEvents`): source `peer:<name>`, trust `external`.
   * Reserved: agents cannot publish under `peer/`. Never re-bridged.
   */
  "peer/<peer>/<topic>": {
    peer: string;
    remoteEventId: string;
    remoteTopic: string;
    remoteTrust: "internal" | "owner" | "agent" | "external";
    remoteTimestamp: number;
    payload: JsonValue;
  };
}

/** A Core topic template (`agent/created`, `schedule/<id>`, ...). */
export type CoreTopic = keyof CoreEventMap;
