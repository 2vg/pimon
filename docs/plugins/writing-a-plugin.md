# Writing a plugin

A plugin is a TypeScript (or JavaScript) module whose default export, or `plugin` export, is a `PimonPlugin`. The daemon imports it, checks its versions, and calls `start(ctx)`. Everything a plugin can do goes through that `PluginContext`.

## 1. Write it

`hello/plugin.ts`:

```ts
import { defineAgentTool, type PimonPlugin, z } from "pimon/sdk";

const plugin: PimonPlugin = {
  name: "hello",              // [a-z0-9][a-z0-9._-]*, also its data directory name
  apiVersion: 1,
  version: "0.1.0",
  minSdkVersion: "0.1.0",     // older daemons refuse to load it
  start(ctx) {
    const greet = defineAgentTool({
      name: "hello_greet",
      description: "Greet someone by name.",
      input: z.object({ name: z.string() }),
      execute: ({ name }) => ({ text: `Hello, ${name}!` }),
    });

    // Give every agent the tool when its session opens.
    ctx.hooks.on("agent.open.before", ({ request }) => ({ ...request, tools: [...request.tools, greet] }));

    // Log every finished turn (a durable hook: re-delivered after a crash).
    ctx.hooks.on("agent.turn.after", ({ agent, outcome }) => ctx.log(`${agent.id} turn ${outcome.kind}`));

    // An RPC (POST /rpc/hello.ping) and an HTTP route (GET /plugins/hello/status).
    ctx.rpc.handle("hello.ping", () => ({ pong: true }));
    ctx.http.route("GET", "/status", () => ({ status: 200, body: { ok: true } }), { auth: "admin" });

    return { stop: () => ctx.log("bye") };
  },
};

export default plugin;
```

Plugins import **only** `pimon/sdk` (`sdk/plugin.ts`). It re-exports `z` so tool schemas use the same zod instance as the daemon.

`pimon` is not on npm yet, so to resolve `pimon/sdk` from a plugin outside the clone, run `bun link` in the pimon clone and `bun link pimon` in the plugin's directory. (A plugin inside the clone can import the SDK by relative path, e.g. `../../sdk/plugin.ts`.)

## 2. Load it

With the daemon running:

```sh
pimon plugin add ./hello/plugin.ts --options '{"greeting":"hi"}'
pimon plugin list
```

`add` persists the entry to `settings.json` `plugins`. `ctx.options` holds the `--options` JSON. A directory works too, if it has `pimon-plugin.json` `{"entry": "..."}`, `package.json` `"pimon"`/`"main"`, or a `plugin.ts`/`index.ts`.

If `start` throws, `plugin add` fails with that error and nothing is persisted. A plugin listed in `settings.json` that fails at daemon start stops the daemon from starting (check `pimon logs`).

## 3. Iterate with hot reload

```sh
pimon plugin reload hello --watch
```

Every save re-imports the entry module, validates it, stops the old instance and starts the new one. Reload re-imports only the entry module; run `pimon restart` if helper modules changed. Open agent sessions keep their tools until they reopen (`ctx.agents.reload(id)` forces it).

## Automatic cleanup

Everything registered through `ctx` is undone when the plugin stops, reloads or fails to start: hooks, RPC handlers, HTTP routes, bus subscriptions, agent and peer subscriptions, reserved topics, tool grants, source types and started sources, registered providers. `ctx.signal` aborts at the same moment, for your own timers and fetches. `stop()` is only for resources you created yourself.

## The context at a glance

| Member | Purpose |
|---|---|
| `ctx.agents` | Create, send, update, archive agents; `subscribe` to live events |
| `ctx.hooks` | Lifecycle and permission hooks |
| `ctx.events` | Bus publish/subscribe, persistent `state`, rules, `scheduler`, sources, `grantTools` |
| `ctx.models` | List models, register providers, manage credentials |
| `ctx.rpc` | Named handlers callable at `POST /rpc/<name>` |
| `ctx.http` | Routes under `/plugins/<name>/` (`auth: "admin"` or `"none"`), JSON or SSE |
| `ctx.peers` | Federation: remote agents, models, RPC, publish |
| `ctx.dataDir` | `$PIMON_HOME/plugins/<name>`; agents cannot access it unless you return `protectedExceptions` |
| `ctx.options`, `ctx.node`, `ctx.sdkVersion`, `ctx.log`, `ctx.signal` | Config, identity, version, logging, lifetime |

Full API: [sdk.md](../reference/sdk.md). Runnable examples: [examples/README.md](../../examples/README.md), starting with [examples/hello-hook/plugin.ts](../../examples/hello-hook/plugin.ts). Recipes: [cookbook.md](cookbook.md).

## Versioning

- `apiVersion` must be `1` (the plugin API major).
- `minSdkVersion` is compared to the daemon's `PLUGIN_SDK_VERSION` (`"0.1.0"`); minor bumps add features, patch bumps fix bugs.
