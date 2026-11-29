// Agent tools for the scheduler: per-agent schedules (cron, every N minutes, once). The owner is always
// the calling agent; the model cannot pick another.
import { z } from "zod";
import type { AgentToolDefinition } from "../sdk/plugin.ts";
import type { Scheduler } from "./scheduler.ts";

export function createScheduleTools(scheduler: Scheduler): AgentToolDefinition[] {
  const create: AgentToolDefinition = {
    name: "schedule_create",
    description:
      "Schedule a task for yourself: at a cron time (daemon local time), every N minutes, or once at an ISO time. When it fires you get the task as a message. Re-using an id replaces that schedule.",
    input: z.object({
      id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).describe("Your name for it, e.g. daily-report"),
      cron: z.string().optional().describe('Five-field cron, e.g. "0 9 * * 1-5"'),
      everyMinutes: z.number().int().min(1).optional(),
      at: z.string().optional().describe("ISO time with offset, fires once"),
      task: z.string().min(1).max(4_000).describe("What to do when it fires"),
      catchUp: z.boolean().optional().describe("Replay one run missed while the daemon was down"),
    }),
    async execute(input, { agent }) {
      const schedule = scheduler.add({ ...(input as object), owner: agent.id });
      return { text: `Scheduled ${schedule.id}.`, structuredContent: schedule };
    },
  };
  const list: AgentToolDefinition = {
    name: "schedule_list",
    description: "Your schedules.",
    input: z.object({}),
    async execute(_input, { agent }) {
      return { text: JSON.stringify(scheduler.list(agent.id), null, 2) };
    },
  };
  const remove: AgentToolDefinition = {
    name: "schedule_delete",
    description: "Delete one of your schedules.",
    input: z.object({ id: z.string() }),
    async execute(input, { agent }) {
      const { id } = input as { id: string };
      if (!scheduler.remove(id, agent.id)) throw new Error(`No schedule ${id}`);
      return { text: `Deleted ${id}.` };
    },
  };
  return [create, list, remove];
}
