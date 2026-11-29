// Two rule files: `rules.json` is the person's and the plugin never writes it; `agent-rules.json`
// holds the subscriptions agents made through the bus tools, each with its owner.
import { existsSync } from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./json-file.ts";
import { z } from "zod";
import { type Rule, RuleSchema, RulesFileSchema } from "./rules.ts";
import { type Timer, TimerSchema } from "./timers.ts";

const TimersFileSchema = z.object({ timers: z.array(TimerSchema).default([]) });

/** A runaway agent cannot fill the bus with subscriptions. */
export const MAX_RULES_PER_AGENT = 20;

export class RuleFiles {
  readonly userFile: string;
  readonly agentFile: string;

  constructor(dataDir: string) {
    this.userFile = path.join(dataDir, "rules.json");
    this.agentFile = path.join(dataDir, "agent-rules.json");
  }

  ensure(): void {
    // Only whether it exists: a broken file is reported by the rule reload, not thrown at startup.
    if (!existsSync(this.userFile)) writeJsonFile(this.userFile, { rules: [] });
  }

  /** Throws on an invalid file, so the caller can keep the rules already running. */
  loadAll(): Rule[] {
    return [...this.read(this.userFile), ...this.agentRules()];
  }

  /** Timers live next to the rules in the person's file; agents use schedules (events/scheduler.ts) instead. */
  loadTimers(): Timer[] {
    return TimersFileSchema.parse(readJsonFile(this.userFile) ?? {}).timers;
  }

  agentRules(): Rule[] {
    return this.read(this.agentFile);
  }

  addAgentRule(owner: string, input: unknown): Rule {
    const rule = RuleSchema.parse({ ...(input as object), owner });
    const existing = this.agentRules();
    const prior = existing.find((item) => item.id === rule.id);
    if (prior && prior.owner !== owner) throw new Error(`Rule ${rule.id} belongs to another agent`);
    const others = existing.filter((item) => item.id !== rule.id);
    if (others.filter((item) => item.owner === owner).length >= MAX_RULES_PER_AGENT) {
      throw new Error(`An agent can hold at most ${MAX_RULES_PER_AGENT} rules; remove one first`);
    }
    writeJsonFile(this.agentFile, { rules: [...others, rule] });
    return rule;
  }

  removeAgentRule(owner: string, id: string): void {
    const existing = this.agentRules();
    const rule = existing.find((item) => item.id === id);
    if (!rule) throw new Error(`No agent rule ${id}`);
    if (rule.owner !== owner) throw new Error(`Rule ${id} belongs to another agent`);
    writeJsonFile(this.agentFile, { rules: existing.filter((item) => item.id !== id) });
  }

  /** Drops every rule an agent owns; returns how many went. */
  removeAgentRulesOf(owner: string): number {
    const existing = this.agentRules();
    const kept = existing.filter((item) => item.owner !== owner);
    if (kept.length !== existing.length) writeJsonFile(this.agentFile, { rules: kept });
    return existing.length - kept.length;
  }

  private read(file: string): Rule[] {
    return RulesFileSchema.parse(readJsonFile(file) ?? {}).rules;
  }
}
