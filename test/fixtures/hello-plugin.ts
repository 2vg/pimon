// A minimal third-party plugin on the public SDK only: an agent with its own system prompt and
// tool, hooks, RPCs, an HTTP route, bus events and a protected exception. Options:
// `failStart` (throw in start), `exceptions` (its protectedExceptions).
import { defineAgentTool, type PimonPlugin, z } from "../../sdk/plugin.ts";

export const HELLO_PROMPT = "You are the hello agent. Greet whoever you are asked to.";

const plugin = {
  name: "hello",
  apiVersion: 1,
  start(ctx) {
    if (ctx.options.failStart) throw new Error("hello refuses to start");
    const seen: string[] = [];
    const greetings: string[] = [];
    const deltas: string[] = [];
    const greet = defineAgentTool({
      name: "hello_greet",
      description: "Greet someone by name.",
      input: z.object({ name: z.string() }),
      execute: ({ name }, { agent }) => {
        greetings.push(`${agent.id}:${name}`);
        ctx.events.publish({ topic: "hello/greeted", source: "hello", payload: { agentId: agent.id, name } });
        return { text: `Hello, ${name}!` };
      },
    });
    const removers = [
      ctx.hooks.on("agent.create.after", ({ agent }) => void seen.push(`create ${agent.id}`)),
      ctx.hooks.on("agent.turn.after", ({ agent, outcome, deliveryId }) => {
        seen.push(`turn ${agent.id} ${outcome.kind} ${deliveryId ? "durable" : "plain"}`);
      }),
      ctx.agents.subscribe((event) => {
        if (event.type === "turn.ended") seen.push(`event ${event.agentId} ${event.outcome.kind}`);
        else if (event.type === "delta") deltas.push(event.text);
        else if (event.type === "status") seen.push(`status ${event.agentId} ${event.status}`);
      }),
      ctx.events.subscribe("agent/turn/completed", (event) => void seen.push(`bus ${event.topic} ${event.trust}`)),
      ctx.rpc.handle("hello.start", async (input) => {
        const { cwd, model, prompt } = input as { cwd: string; model: string; prompt: string };
        const agent = await ctx.agents.create({
          model,
          cwd,
          prompt,
          systemPrompt: { mode: "replace", text: HELLO_PROMPT },
          tools: [greet],
          metadata: { hello: true },
          modeId: "full",
        });
        return { id: agent.id };
      }),
      ctx.rpc.handle("hello.state", () => ({ seen, greetings, deltas: deltas.join(""), dataDir: ctx.dataDir })),
      ctx.http.route("GET", "/status", () => ({ status: 200, body: { ok: true, greetings } }), { auth: "admin" }),
    ];
    ctx.log("hello started");
    return {
      protectedExceptions: (ctx.options.exceptions as string[] | undefined) ?? ["notes"],
      stop() {
        for (const remove of removers) remove();
      },
    };
  },
} satisfies PimonPlugin;

export default plugin;
