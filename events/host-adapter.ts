// Agent lifecycle hooks become `agent/...` bus events, and `agent.send` actions go out through the
// agent API. It also carries a wake-up's ancestry across the agent's turn, so a rule that wakes an
// agent does not fire again on that agent's reply.
import type { AgentApi, HookAgent, HookApi } from "../sdk/plugin.ts";
import type { EventBus, JsonValue } from "./bus.ts";
import type { AgentSendRequest, RuleEffects } from "./rules.ts";

interface Wake {
  ruleId: string;
  hop: number;
  eventId: string;
  chain: string[];
  /** Turn ends the stamp survives. A message steered into a running turn may fold into it or
   * start the next one, so a busy target keeps it through both; over-stamping is the safe side. */
  turnEndsLeft: number;
}

function agentPayload(agent: HookAgent): Record<string, JsonValue> {
  return {
    agentId: agent.id,
    title: agent.title,
    workspaceId: agent.workspaceId,
    parentId: agent.parentId,
    labels: agent.labels,
    provider: agent.provider,
    cwd: agent.cwd,
  };
}

const SEEN_DELIVERIES_LIMIT = 500;

export class HostAdapter implements RuleEffects {
  private readonly wakes = new Map<string, Wake>();
  private readonly openTurns = new Set<string>();
  /** Bounded set of durable hook deliveryIds already bridged to the bus (prevents duplicate rule fires on redelivery). */
  private readonly seenDeliveries = new Set<string>();

  private readonly bus: EventBus;
  private readonly agents: Pick<AgentApi, "get" | "send"> & Partial<Pick<AgentApi, "unarchive">>;

  constructor(bus: EventBus, agents: Pick<AgentApi, "get" | "send"> & Partial<Pick<AgentApi, "unarchive">>) {
    this.bus = bus;
    this.agents = agents;
  }

  private alreadyDelivered(deliveryId: unknown): boolean {
    if (typeof deliveryId !== "string" || !deliveryId) return false;
    if (this.seenDeliveries.has(deliveryId)) return true;
    this.seenDeliveries.add(deliveryId);
    if (this.seenDeliveries.size > SEEN_DELIVERIES_LIMIT) {
      const oldest = this.seenDeliveries.values().next().value;
      if (oldest !== undefined) this.seenDeliveries.delete(oldest);
    }
    return false;
  }

  register(hooks: HookApi): Array<() => void> {
    const publishAgent = (
      topic: string,
      agent: HookAgent,
      extra: Record<string, JsonValue> = {},
    ) => {
      // Background helpers (classifiers, summarizers) would flood the bus and loop easily.
      if (agent.background) return;
      // Every event of a woken agent carries the wake-up's ancestry, not only its turn end.
      const wake = this.wakes.get(agent.id);
      this.bus.publish({
        topic,
        source: "host",
        payload: {
          ...agentPayload(agent),
          ...extra,
          ...(wake ? { wokenBy: wake.ruleId } : {}),
        },
        ...(wake ? { causationId: wake.eventId, hop: wake.hop, chain: wake.chain } : {}),
      });
    };
    return [
      hooks.on("agent.create.after", async ({ agent }) => {
        publishAgent("agent/created", agent);
      }),
      hooks.on("agent.archive.after", async ({ agent, archivedAt, deliveryId }) => {
        if (this.alreadyDelivered(deliveryId)) return;
        publishAgent("agent/archived", agent, { archivedAt });
        this.forget(agent.id);
      }),
      hooks.on("agent.delete.after", async ({ agent }) => {
        publishAgent("agent/deleted", agent);
        this.forget(agent.id);
      }),
      hooks.on("agent.turn.before", async ({ agent, turnId }) => {
        this.openTurns.add(agent.id);
        publishAgent("agent/turn/started", agent, { turnId });
      }),
      hooks.on("agent.turn.after", async ({ agent, turnId, outcome, deliveryId }) => {
        if (this.alreadyDelivered(deliveryId)) return;
        this.openTurns.delete(agent.id);
        // Taken before publishing: a rule this turn end wakes the agent with sets a new stamp at once.
        const wake = this.wakes.get(agent.id);
        publishAgent(`agent/turn/${outcome.kind}`, agent, {
          turnId,
          outcome: outcome as unknown as JsonValue,
        });
        if (wake && --wake.turnEndsLeft <= 0 && this.wakes.get(agent.id) === wake) this.wakes.delete(agent.id);
      }),
      hooks.on("agent.permission.before", async ({ agent, request }) => {
        publishAgent("agent/permission/requested", agent, {
          requestId: request.id,
          kind: request.kind,
        });
      }),
    ];
  }

  /** An archived or deleted agent's wake-up and open turn must not stamp anything later. */
  private forget(agentId: string): void {
    this.wakes.delete(agentId);
    this.openTurns.delete(agentId);
  }

  /** The wake-up an agent is acting under, so what it publishes keeps the chain and hop count. */
  ancestry(
    agentId: string,
  ): { wokenBy: string; causationId: string; hop: number; chain: string[] } | null {
    const wake = this.wakes.get(agentId);
    return wake
      ? { wokenBy: wake.ruleId, causationId: wake.eventId, hop: wake.hop, chain: wake.chain }
      : null;
  }

  async sendToAgent(request: AgentSendRequest): Promise<void> {
    const snapshot = this.agents.get(request.agentId);
    if (!snapshot) throw new Error(`Agent ${request.agentId} not found`);
    if (!request.unarchive) {
      if (snapshot.archivedAt) throw new Error(`Agent ${request.agentId} is archived`);
    } else if (snapshot.archivedAt) {
      if (!this.agents.unarchive) throw new Error(`Agent ${request.agentId} is archived and cannot be unarchived here`);
      await this.agents.unarchive(request.agentId);
    }
    // Preserve prior wake ancestry when another rule steers an already-woken turn so loop guards cannot be erased.
    const prior = this.openTurns.has(request.agentId) ? this.wakes.get(request.agentId) : undefined;
    const nextChain = [...(request.cause.chain ?? []), request.ruleId];
    const mergedChain = prior ? [...new Set([...prior.chain, ...nextChain])] : nextChain;
    const wake: Wake = {
      ruleId: request.ruleId,
      hop: prior ? Math.max(prior.hop, request.cause.hop + 1) : request.cause.hop + 1,
      eventId: request.cause.id,
      chain: mergedChain,
      turnEndsLeft: this.openTurns.has(request.agentId) ? 2 : 1,
    };
    this.wakes.set(request.agentId, wake);
    try {
      await this.agents.send(request.agentId, request.text, { behavior: request.behavior });
    } catch (error) {
      // A failed send must not stamp the agent's next, unrelated turn (restore prior wake if one existed).
      if (this.wakes.get(request.agentId) === wake) {
        if (prior) this.wakes.set(request.agentId, prior);
        else this.wakes.delete(request.agentId);
      }
      throw error;
    }
  }
}
