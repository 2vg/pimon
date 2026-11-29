// A minimal delegation plugin on the public SDK only, for Core tests. Agents labelled
// `role: lead` get `delegate`, `respond_permission` and `archive_worker` (attached at every session
// open, so they survive idle-close and restarts) plus the bus/schedule tools. `delegate` starts a
// child labelled `role: worker`; the worker's tool requests are allowed at once unless its `ask`
// label names the tool or it reads outside its cwd, in which case the lead is told and answers.
// A worker's finished turn is relayed to its lead (a durable hook, so a crash re-delivers it).
import path from "node:path";
import { type AgentToolDefinition, defineAgentTool, type PimonPlugin, z } from "../../sdk/plugin.ts";

const isLead = (labels: Record<string, string>) => labels.role === "lead";
const isWorker = (labels: Record<string, string>) => labels.role === "worker";
const inside = (file: string, dir: string) => {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const plugin: PimonPlugin = {
  name: "delegate",
  apiVersion: 1,
  start(ctx) {
    const notify = async (targetId: string, text: string) => {
      const target = ctx.agents.get(targetId);
      if (!target || target.archivedAt) return;
      await ctx.agents.send(targetId, text, { behavior: "queue" });
    };
    const tools: AgentToolDefinition[] = [
      defineAgentTool({
        name: "delegate",
        description: "Start a worker agent on a brief.",
        input: z.object({
          model: z.string(),
          title: z.string(),
          brief: z.string(),
          ask: z.array(z.string()).optional(),
          thinkingLevel: z.string().optional(),
        }),
        async execute(input, { agent }) {
          try {
            const child = await ctx.agents.create({
              model: input.model,
              cwd: agent.cwd,
              parentId: agent.id,
              title: input.title,
              labels: { role: "worker", ...(input.ask?.length ? { ask: input.ask.join(",") } : {}) },
              ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
            });
            await ctx.agents.send(child.id, `<brief>\n${input.brief}\n</brief>`);
            return { text: `Started ${child.id}` };
          } catch (error) {
            return { isError: true, text: error instanceof Error ? error.message : String(error) };
          }
        },
      }),
      defineAgentTool({
        name: "respond_permission",
        description: "Answer a worker's pending tool request.",
        input: z.object({ agentId: z.string(), requestId: z.string(), decision: z.enum(["allow", "deny"]), message: z.string().optional() }),
        async execute(input) {
          await ctx.agents.answerPermission(input.agentId, input.requestId, {
            behavior: input.decision,
            ...(input.message ? { message: input.message } : {}),
          });
          return { text: `Answered ${input.requestId}: ${input.decision}` };
        },
      }),
      defineAgentTool({
        name: "archive_worker",
        description: "Archive a worker agent.",
        input: z.object({ agentId: z.string() }),
        async execute(input) {
          await ctx.agents.archive(input.agentId);
          return { text: `Archived ${input.agentId}` };
        },
      }),
    ];
    const offs = [
      ctx.events.grantTools((request) => isLead(request.labels)),
      ctx.hooks.on("agent.open.before", ({ request }) =>
        isLead(request.labels) ? { ...request, tools: [...request.tools, ...tools] } : undefined,
      ),
      ctx.hooks.on("agent.permission.before", async ({ agent, request }) => {
        if (!isWorker(agent.labels) || !agent.parentId) return;
        const asks = (agent.labels.ask ?? "").split(",").includes(request.name.toLowerCase());
        const file = request.input.file_path ?? request.input.path;
        const target = typeof file === "string" && file ? path.resolve(agent.cwd, file) : null;
        if (!asks && !(target && !inside(target, agent.cwd))) {
          await ctx.agents.answerPermission(agent.id, request.id, { behavior: "allow" });
          return;
        }
        await notify(agent.parentId, `[Worker] ${agent.title ?? agent.id} is waiting on a tool request \`${request.id}\` (agent ${agent.id}): ${request.title}.`);
      }),
      ctx.hooks.on("agent.turn.after", async ({ agent, turnId, outcome }) => {
        if (!isWorker(agent.labels) || !agent.parentId) return;
        try {
          const reply =
            turnId === null && outcome.kind !== "completed"
              ? undefined
              : ctx.agents
                  .timeline(agent.id)
                  .filter((e) => (turnId === null || e.turnId === turnId) && e.item.type === "assistant_message")
                  .at(-1)?.item.text;
          let status = "finished a turn";
          if (outcome.kind === "failed") status = `failed: ${outcome.error.message}`;
          if (outcome.kind === "canceled") status = `was canceled: ${outcome.reason}`;
          await notify(agent.parentId, `[Worker] ${agent.title ?? agent.id} (agent ${agent.id}) ${status}.\n\n${reply ?? "(no reply text)"}`);
        } catch (error) {
          // Durable hook: a throw would re-fire at every start (e.g. the lead was deleted).
          ctx.log(`could not relay ${agent.id}'s turn: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    ];
    return { stop: () => offs.forEach((off) => off()) };
  },
};

export default plugin;
