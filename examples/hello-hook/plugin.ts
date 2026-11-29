// hello-hook: the three ways a plugin plugs into pimon.
//   1. an HTTP route:   GET /plugins/hello-hook/hello (daemon token required)
//   2. an agent tool:   `hello_time`, given to every agent whose session opens
//   3. a lifecycle hook: `agent.turn.after` counts finished turns
// Outside this repository, import from "pimon/sdk" instead of the relative path.
import { defineAgentTool, type PimonPlugin, z } from "../../sdk/plugin.ts";

const plugin: PimonPlugin = {
  name: "hello-hook",
  apiVersion: 1,
  description: "Example: an HTTP route, an agent tool and a turn hook",
  start(ctx) {
    const turns: Record<string, number> = { completed: 0, failed: 0, canceled: 0 };

    const timeTool = defineAgentTool({
      name: "hello_time",
      description: "Returns the current time on the daemon's machine, with an optional greeting.",
      input: z.object({ name: z.string().optional() }),
      execute: ({ name }) => ({ text: `${name ? `Hello, ${name}! ` : ""}It is ${new Date().toISOString()}.` }),
    });

    // Tools added here come back after every reopen and restart (the hook runs on each open).
    ctx.hooks.on("agent.open.before", ({ request }) => ({ ...request, tools: [...request.tools, timeTool] }));

    // Durable hook: it may arrive again after a crash, so a real plugin would dedupe on `deliveryId`.
    ctx.hooks.on("agent.turn.after", ({ agent, outcome }) => {
      turns[outcome.kind] = (turns[outcome.kind] ?? 0) + 1;
      ctx.log(`turn of ${agent.id} ${outcome.kind}`);
    });

    ctx.http.route("GET", "/hello", () => ({ status: 200, body: { hello: "world", turns } }), { auth: "admin" });

    // Everything registered through ctx is removed automatically when the plugin stops.
    return {};
  },
};

export default plugin;
