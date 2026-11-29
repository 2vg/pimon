# Plugin cookbook

Four short recipes. Each is a complete plugin; load it with `pimon plugin add <file>`. See [writing-a-plugin.md](writing-a-plugin.md) for the basics and [sdk.md](../reference/sdk.md) for the full API.

## 1. Gate tools and intercept turns with hooks

Deny shell commands that look destructive, auto-allow `git status`, add a system prompt line, and note every turn.

```ts
import type { PimonPlugin } from "pimon/sdk";

const DANGEROUS = /\brm\s+-rf\b|\bgit\s+push\s+--force\b/;

const plugin: PimonPlugin = {
  name: "guard",
  apiVersion: 1,
  start(ctx) {
    ctx.hooks.on("agent.permission.decide", ({ request }) => {
      if (request.detail.type !== "shell") return; // no opinion: the mode decides
      const command = String(request.detail.command ?? "");
      if (DANGEROUS.test(command)) return { decision: "deny", message: "Blocked by the guard plugin." };
      if (command.trim() === "git status") return { decision: "allow" };
    });
    ctx.hooks.on("agent.open.before", ({ request }) => ({
      ...request,
      appendSystemPrompt: [...request.appendSystemPrompt, "Never force-push."],
    }));
    ctx.hooks.on("agent.turn.before", ({ agent, turnId }) => ctx.log(`${agent.id} starts ${turnId}`));
    return {};
  },
};
export default plugin;
```

`deny` from any plugin wins immediately; `ask` beats `allow`. Shell requests have `detail.type: "shell"`; reads, edits and writes carry `detail.filePath`.

## 2. React to bus events and keep state

Count failed turns per agent in persistent bus state, and publish an alert on the third failure.

```ts
import type { PimonPlugin } from "pimon/sdk";

const plugin: PimonPlugin = {
  name: "failure-watch",
  apiVersion: 1,
  start(ctx) {
    ctx.events.reserveTopics(["failure-watch/"]); // agents cannot spoof our topics
    ctx.events.subscribe("agent/turn/failed", (event) => {
      const { agentId } = event.payload as { agentId: string };
      const key = `failure-watch/${agentId}`;
      const count = Number(ctx.events.state.get(key) ?? 0) + 1;
      ctx.events.state.set(key, count); // persisted; publishes state/failure-watch/<id>
      if (count === 3) {
        ctx.events.publish({ topic: "failure-watch/alert", source: "failure-watch", payload: { agentId, count } });
      }
    });
    ctx.events.subscribe("agent/turn/completed", (event) => {
      const { agentId } = event.payload as { agentId: string };
      ctx.events.state.set(`failure-watch/${agentId}`, undefined); // reset
    });
    return {};
  },
};
export default plugin;
```

`state` values are JSON (256 KB each, 1000 keys). Subscriptions and reservations are removed when the plugin stops.

## 3. Schedule a recurring autonomous check

Create a long-lived agent once, then wake it every weekday morning with a task.

```ts
import type { PimonPlugin } from "pimon/sdk";

const plugin: PimonPlugin = {
  name: "morning-check",
  apiVersion: 1,
  async start(ctx) {
    const cwd = String(ctx.options.cwd ?? process.cwd());
    const model = String(ctx.options.model ?? "anthropic/claude-sonnet-5-5");
    // Reuse our agent across restarts: find it by label.
    let agent = ctx.agents.list().find((a) => a.labels.owner === "morning-check");
    agent ??= await ctx.agents.create({ model, cwd, title: "Morning check", labels: { owner: "morning-check" }, modeId: "plan" });
    ctx.events.scheduler.add({
      id: "weekday-9am",
      owner: agent.id,
      cron: "0 9 * * 1-5", // daemon local time
      task: "Check CI status and open issues in this repo. Summarize anything that needs attention.",
      catchUp: true, // run once if the daemon was down at 9:00
    });
    return {};
  },
};
export default plugin;
```

Re-adding the same `id` and `owner` replaces the schedule, so this is safe on every start. Schedules persist in `events/schedules.json` and are not removed when the plugin stops; call `ctx.events.scheduler.remove(id, owner)` to drop one.

## 4. Call a peer node from a plugin tool

Give agents a tool that delegates a task to an agent on another daemon.

```ts
import { defineAgentTool, type PimonPlugin, z } from "pimon/sdk";

const plugin: PimonPlugin = {
  name: "remote-runner",
  apiVersion: 1,
  start(ctx) {
    const peer = String(ctx.options.peer ?? "server");
    const runRemote = defineAgentTool({
      name: "run_on_server",
      description: `Start an agent on peer "${peer}" with a task. Returns the remote agent id.`,
      input: z.object({ cwd: z.string(), task: z.string() }),
      async execute({ cwd, task }) {
        if (ctx.peers.get(peer)?.status === "offline") return { text: `Peer ${peer} is offline.`, isError: true };
        const remote = ctx.peers.agents(peer);
        const created = await remote.create({ model: "anthropic/claude-sonnet-5-5", cwd, prompt: task });
        return { text: `Started ${created.id} on ${peer}.`, structuredContent: { peer, agentId: created.id } };
      },
    });
    // Only agents labeled remote=yes get the tool.
    ctx.hooks.on("agent.open.before", ({ request }) =>
      request.labels.remote === "yes" ? { ...request, tools: [...request.tools, runRemote] } : undefined,
    );
    return {};
  },
};
export default plugin;
```

Register the peer first (`pimon peer add server <url> --token-env ...`, see [federation](../concepts/federation.md)). Create agents with `labels: {"remote": "yes"}` to give them the tool, or change the predicate.
