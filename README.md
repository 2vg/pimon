# pimon

> **Pi gives you an agent. pimon gives it a home.**
>
> <sub>Events, hooks, schedules, federation, and plugins — headless by design. ~~Not emergency food.~~</sub>

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)
![Bun >= 1.4](https://img.shields.io/badge/bun-%3E%3D1.4-black.svg)

pimon is an always-on, headless daemon that hosts [Pi](https://github.com/earendil-works) coding agents as long-running services on Windows, macOS and Linux. Agents keep running across restarts, wake on events and schedules, ask for permission through hooks, and reach other machines through federation. UIs, bots and workflows are plugins.

> [!WARNING]
> pimon is still in an early stage of development. The SDK API may be subject to change, and there could be undiscovered bugs. It is likely unsuitable for use in a production environment, so please exercise caution.

```
┌─────────────────────────────────────────────────────────────┐
│  Application / Plugins   GUIs, bots, workflows              │
├─────────────────────────────────────────────────────────────┤
│  pimon                   events, hooks, scheduler,          │
│                          federation, plugin runtime         │
├─────────────────────────────────────────────────────────────┤
│  Pi                      harness, context, tools, providers │
├─────────────────────────────────────────────────────────────┤
│  LLM                                                        │
└─────────────────────────────────────────────────────────────┘
```

**pimon provides mechanism; plugins decide policy.**

## Quick start

Requires **[Bun](https://bun.sh) 1.4+** (installs dependencies, runs scripts, and can run the daemon and CLI directly) or **Node.js 24+**, plus git. v0.1 is distributed from GitHub (not yet on npm).

```sh
# 1. Clone and install
git clone https://github.com/2vg/pimon
cd pimon
bun install
bun link                                   # puts `pimon` on your PATH

# 2. Provide a model credential (or put it in ~/.pimon/auth.json)
export ANTHROPIC_API_KEY=sk-ant-...        # PowerShell: $env:ANTHROPIC_API_KEY = "sk-ant-..."

# 3. Start the daemon and run an agent
pimon init
pimon start -d
pimon agent create --model anthropic/claude-sonnet-5-5 --cwd . --prompt "Summarize this repo."
pimon agent watch <id>                     # the id printed by `agent create`, e.g. agent-1
```

pimon ships with zero bundled plugins (`"plugins": []`). Full walkthrough: [docs/getting-started/quick-start.md](docs/getting-started/quick-start.md).

## What pimon gives you

- **Durable agent host:** parent/child agents, steer/queue/interrupt, idle eviction, an outbox and crash recovery (`kill -9` safe), turn and child caps.
- **Permissions and hooks:** `default` / `plan` / `full` modes, a non-overridable `$PIMON_HOME` guard, and lifecycle and permission hooks (durable hooks are re-delivered after a crash).
- **Event bus:** MQTT-style topics with trust levels, declarative rules with loop prevention and prompt-injection fencing, a persistent event log, and SSE replay.
- **Scheduler and sources:** cron, interval and one-shot schedules that wake agents; HMAC-verified webhooks.
- **Federation:** peer-to-peer daemons, remote agent control, and cross-node event bridging.
- **Plugin runtime:** one typed SDK (`pimon/sdk`), hot reload, automatic cleanup, and install from a path, git or npm. There are no built-in plugins yet, but we plan to include several useful plugins in the repository in the future.

Secure by default: loopback-only API with a bearer token; a remote bind requires an explicit `allowRemote`.

## Documentation

| Topic | Link |
|---|---|
| Quick start | [docs/getting-started/quick-start.md](docs/getting-started/quick-start.md) |
| Configuration | [docs/getting-started/configuration.md](docs/getting-started/configuration.md) |
| Architecture | [docs/concepts/architecture.md](docs/concepts/architecture.md) |
| Runtime and events | [docs/concepts/runtime-and-events.md](docs/concepts/runtime-and-events.md) |
| Federation | [docs/concepts/federation.md](docs/concepts/federation.md) |
| Security | [docs/concepts/security.md](docs/concepts/security.md) |
| Writing a plugin | [docs/plugins/writing-a-plugin.md](docs/plugins/writing-a-plugin.md) |
| Plugin cookbook | [docs/plugins/cookbook.md](docs/plugins/cookbook.md) |
| CLI reference | [docs/reference/cli.md](docs/reference/cli.md) |
| HTTP & SSE API | [docs/reference/http-api.md](docs/reference/http-api.md) |
| Plugin SDK reference | [docs/reference/sdk.md](docs/reference/sdk.md) |
| Event reference | [docs/reference/events.md](docs/reference/events.md) |
| Examples | [examples/README.md](examples/README.md) |

## Credits and inspiration

- **[Pi](https://github.com/earendil-works)** (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) is the foundation. pimon hosts Pi agents and does not re-implement the harness, tools or providers.
- **[Pine](https://github.com/pmndre/pine)** is the inspiration for pimon's reactive ADE model. As a real-world check of the abstraction, a private Pine compatibility plugin already runs Pine's GUI mostly as-is on top of pimon, using only the public SDK. Some areas are still unverified, and that plugin is not published yet.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 2vg
