# Architecture

## The stack

```
┌──────────────────────────────────────────────────────────┐
│  Application / Plugins    GUIs, bots, workflows, policy  │
├──────────────────────────────────────────────────────────┤
│  pimon Core               events, hooks, scheduler,      │
│                           federation, plugin runtime     │
├──────────────────────────────────────────────────────────┤
│  Pi                       harness, context, tools,       │
│                           providers                      │
├──────────────────────────────────────────────────────────┤
│  LLM                                                     │
└──────────────────────────────────────────────────────────┘
```

- **Pi** (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) runs one agent well: the tool loop, context and compaction, built-in tools, and model providers.
- **pimon Core** turns Pi agents into a long-running service: many agents, a durable lifecycle, permissions, an event bus, schedules, federation between machines, and a plugin runtime. It is headless: no UI, no prompts of its own.
- **Plugins** decide what the system *does*: UIs, chat bridges, team workflows, guards, custom tools.

## Core principle: mechanism, not policy

> **pimon Core provides mechanism; plugins decide policy.**

Core answers "how": how to run a turn, gate a tool, deliver a hook at least once, route an event, wake an agent on a schedule. It never answers "what": which prompt to use, which tool to allow, which agent to wake, what a UI looks like.

That keeps Core small and stable, and lets very different products (a desktop IDE, a chat bot, an autonomous team) share one runtime.

## Core modules

| Directory | Role |
|---|---|
| `host/` | The agent host over Pi: agent records, parent/child tree, permission gate and modes, steer/queue/interrupt, timeline, live events, turn slots, outbox, durable hooks, crash recovery, idle eviction, persistence. |
| `events/` | The event layer: bus with MQTT-style topics and trust levels, rules, timers, per-agent schedules, webhook sources, persistent event log. |
| `daemon/` | The process: settings, lock, HTTP/SSE API, plugin loader with hot reload, peer manager. |
| `sdk/` | Public contracts. `sdk/plugin.ts` (`pimon/sdk`) for plugins; `sdk/client.ts` (`pimon/client`) and `sdk/client-node.ts` (`pimon/client-node`) for HTTP clients. |
| `cli/` | The `pimon` CLI, an HTTP client of the daemon. |

## Boundaries (enforced)

`test/unit/architecture-boundary.test.ts` walks the import graph with the TypeScript AST and fails the build if:

1. Core (`daemon/`, `host/`, `events/`, `sdk/`) imports anything from `plugins/`.
2. A plugin imports `daemon/`, `host/` or `events/`, or anything in `sdk/` other than `sdk/plugin`.
3. `cli/` loads `host/`, `@earendil-works/pi-*` or `zod` at runtime, even transitively (CLI startup time).

So a plugin sees exactly one surface: the `PluginContext` it gets in `start(ctx)`. See [sdk.md](../reference/sdk.md).

## Request flow

1. A client (CLI, plugin UI, peer) calls the HTTP API or a plugin calls `ctx.agents`.
2. The host opens or reuses the agent's Pi session; `agent.open.before` hooks may add tools, prompts and extensions.
3. Pi runs the turn. Each built-in tool call passes the daemon-home guard, then `agent.permission.decide` hooks, then the mode's default (allow / ask / deny). A plugin tool call skips the guard and goes to the same hooks with default `allow` in every mode (`request.metadata.source` is `"plugin"`).
4. Live events stream to subscribers (`/agents/stream`); lifecycle changes become bus events (`agent/...`) that rules and plugins react to.

## Inspiration and credits

- **Pi** is the foundation: pimon hosts Pi agents and never re-implements the harness.
- **[Pine](https://github.com/pmndre/pine)** is the inspiration for pimon's reactive ADE model. As a real-world check of the abstraction, a private Pine compatibility plugin already runs Pine's GUI mostly as-is on top of pimon Core using only `pimon/sdk`. Some areas are still unverified, and the plugin is not published yet.
