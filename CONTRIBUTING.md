# Contributing to pimon

Thanks for your interest! Issues and pull requests are welcome at [github.com/2vg/pimon](https://github.com/2vg/pimon).

## The design boundary: mechanism, not policy

pimon Core (`daemon/`, `host/`, `events/`, `sdk/`, `cli/`) provides **mechanism**: running agents durably, gating tools, delivering hooks, routing events, scheduling wake-ups, talking to peers, loading plugins. **Policy** (which prompt, which tool is allowed, which agent wakes, what a UI looks like) belongs in plugins.

Before proposing a Core change, ask: *could a plugin do this with the existing SDK?*

- **Yes** → build it as a plugin. If it is broadly useful, propose it as an example or a separate repository.
- **Almost, but a hook or API is missing** → propose the smallest generic primitive that makes it possible (a hook, an event, a context method), not the feature itself.
- **No, it is about the runtime itself** (durability, security, performance, protocol) → a Core change is appropriate.

Why: Core is shared by very different products (desktop IDEs, chat bots, autonomous teams). Every product feature in Core is a decision forced on all of them, and a contract that must stay stable under `apiVersion: 1`. A small Core keeps plugins portable and upgrades safe.

The boundary is enforced by the test suite: `test/unit/architecture-boundary.test.ts` fails if Core imports plugin code, if a plugin imports anything but `sdk/plugin`, or if the CLI pulls in heavy runtime modules.

## Development setup

Requires **Node.js 24+** (the daemon and CLI run on Node), **[Bun](https://bun.sh)** (package manager and script runner) and git.

```sh
git clone https://github.com/2vg/pimon
cd pimon
bun install
bun link                  # optional: global `pimon` pointing at this checkout
```

Run the daemon from source against a throwaway home:

```sh
PIMON_HOME=/tmp/pimon-dev bun run daemon
# in another shell
bun run pimon --home /tmp/pimon-dev status
```

## Before you open a pull request

```sh
bun run test              # vitest: unit + end-to-end (spawns real daemons)
bun run typecheck         # tsc -p .
bun run docs:check        # documentation checks
```

All three must pass.

## Guidelines

- **Keep changes focused.** One concern per pull request; no drive-by refactors.
- **Test behavior, not implementation.** Bug fixes come with a test that fails without the fix. End-to-end tests under `test/e2e/` start real daemons; use them for anything that crosses the HTTP API or a restart.
- **Crash-only thinking.** Anything durable must survive `kill -9` at any point. Write state before acting on it.
- **SDK changes are contracts.** Additive changes bump `PLUGIN_SDK_VERSION` minor; breaking changes need a strong case and would bump `PLUGIN_API_VERSION`. Update `docs/reference/sdk.md` with them.
- **Docs move with code.** A new CLI flag, route, setting or event updates the matching page under `docs/`.
- **Cross-platform.** Windows, macOS and Linux are all supported. Avoid POSIX-only assumptions (signals, paths, permissions) or guard them.
- **Comments explain why**, not what.

## Commit messages

Conventional style is preferred: `feat(events): ...`, `fix(host): ...`, `docs: ...`.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
