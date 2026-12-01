# CLI reference

The `pimon` CLI talks to the local daemon over its HTTP API (see [http-api.md](http-api.md)). Run `bun link` once in your clone to get a global `pimon`; otherwise use `bun run pimon <args>` (it runs from the repository root, so relative paths resolve there). The CLI and daemon run on Node.js 24+.

```
pimon <command> [subcommand] [options]
```

## Global options

| Option | Meaning |
|---|---|
| `--home <dir>` | Daemon home (default: `$PIMON_HOME`, else `~/.pimon`) |
| `--port <n>`, `-p <n>` | Port (default: `$PIMON_PORT`, `settings.port`, else `18720`) |
| `--host <addr>` | Bind/connect host (default: `127.0.0.1`) |
| `--json` | Machine-readable output where supported |
| `--help`, `-h`, `help` | Print usage |

Plural aliases work (`plugins`, `peers`, `agents`), as do `ls` for `list` and `rm` for `remove`.

## Daemon lifecycle

| Command | Description |
|---|---|
| `pimon init [--plugins <csv>] [--name <nodeName>] [--port <n>] [--host <addr>]` | Create `$PIMON_HOME` (`0700`) and write `settings.json`. `plugins` defaults to `[]`. |
| `pimon start [-d\|--daemon] [--plugins <csv>] [--allow-remote]` | Start the daemon. `-d` detaches and waits until it is healthy. `--plugins` overrides `settings.plugins` for this run (sets `PIMON_PLUGINS`; relative paths resolve against the clone root). `--allow-remote` is required to bind a non-loopback `--host`. |
| `pimon stop [--force]` | Ask the daemon to shut down (`POST /shutdown`). `--force` kills it if it does not exit in time; a stale lock is never killed. |
| `pimon restart [-d]` | `stop`, then `start`. |
| `pimon status` | Node, pid, uptime, agents, plugins, peers. Exits `1` when stopped. |
| `pimon logs [-n <lines>] [-f\|--follow]` | Tail `logs/daemon.log` (default 50 lines); `-f` streams live lines. |
| `pimon token` | Print the local URL and bearer token (for peer pairing). |
| `pimon models [--provider <id>]` | List registered models (`REF` is what `--model` expects). This does not prove credentials work. |

## Agents

All agent commands accept `--peer <name>` to act on a peer's agent instead (see [federation](../concepts/federation.md)).

| Command | Description |
|---|---|
| `pimon agent list [--all]` | Agents; `--all` includes archived ones. |
| `pimon agent create --model <provider/model> [--cwd <dir>] [--prompt <text>] [--mode <mode>] [--title <text>]` | Create an agent. `--cwd` defaults to the current directory. `--mode` is `default`, `plan` or `full`. |
| `pimon agent show <id>` | Info, pending permission requests, and the latest turn. |
| `pimon agent watch <id>` | Stream the agent's events until Ctrl+C. |
| `pimon agent send <id> <text...>` | Send a message (steers a running turn). |
| `pimon agent approve <id> <requestId> [--message <text>]` | Allow a pending permission request. |
| `pimon agent deny <id> <requestId> [--message <text>]` | Deny it (dismisses a question). |
| `pimon agent answer <id> <requestId> "Header=answer" ...` | Answer an `ask_user` question request, one argument per question header (split at the first `=`; each header once). Refuses a request that is not a pending question (use `approve`/`deny` for tool requests). |
| `pimon agent abort <id>` | Stop the running turn. |
| `pimon agent archive <id>` | Archive the agent. |

## Plugins

| Command | Description |
|---|---|
| `pimon plugin list` | Name, state, version, reload count, spec. |
| `pimon plugin add <path-or-package> [--options <json>] [--disabled]` | Register and load a plugin. Paths resolve against the current directory. A directory uses `pimon-plugin.json` `"entry"`, `package.json` `"pimon"`/`"main"`, or `plugin.ts`/`index.ts`. |
| `pimon plugin install <source> [--name <n>] [--ref <ref>] [--no-install] [--force] [--git] [--options <json>]` | Install from `github:owner/repo`, a git URL (https/ssh/file/`git@`), a `*.git` path, or a local directory (registered in place). Git sources clone into `$PIMON_HOME/plugins-src/<name>`; dependencies install with `bun install --production` when pimon runs under Bun, otherwise `npm ci\|install --omit=dev` (falling back to a `bun` on PATH); either runs install scripts (skip with `--no-install`). |
| `pimon plugin update <name> [--no-install]` | `git pull --ff-only`, refresh dependencies, reload. Git-installed plugins only. |
| `pimon plugin remove <name> [--purge]` | Unregister; `--purge` also deletes its `plugins-src` checkout. |
| `pimon plugin enable <name>` / `disable <name>` | Toggle without removing. |
| `pimon plugin reload <name> [--watch]` | Hot-reload the entry module; `--watch` reloads on every `.ts`/`.js` change in its directory. |

Reload re-imports only the entry module. Run `pimon restart` if helper modules changed.

> **Trust:** a plugin runs in-process with full daemon privileges. Only install code you trust; `plugin install` from a git URL runs its package install scripts. See [security](../concepts/security.md).

## Peers

| Command | Description |
|---|---|
| `pimon peer list [--ping]` | Configured peers; `--ping` refreshes their status first. |
| `pimon peer add <name> <url> --token <token> \| --token-env <ENV> [--bridge <topic1,topic2>]` | Add a peer and ping it. `--bridge` mirrors the given remote topic patterns locally. |
| `pimon peer remove <name>` | Remove a peer. |
| `pimon peer ping <name>` | Check reachability. Exits `1` unless online. |
| `pimon peer agents [name] [--all]` | One peer's agents (`--all` adds archived), or without a name a federated view (`local` plus all enabled peers). |
| `pimon peer models [name] [--provider <id>]` | One peer's models (optionally by provider), or without a name a federated view (`local` plus all enabled peers). |
| `pimon peer rpc <name> <method> [json]` | Call a plugin RPC on a peer. |

## OS service

```
pimon service print|install|uninstall|status [--allow-remote]
```

| Platform | What `install` creates |
|---|---|
| Linux | systemd user unit `~/.config/systemd/user/pimon.service` (`Restart=on-failure`) |
| macOS | launchd agent `~/Library/LaunchAgents/dev.pimon.plist` |
| Windows | `$PIMON_HOME/service-launcher.cmd` + Scheduled Task `PimonDaemon` (at logon) |

`print` shows the rendered file without installing. `--home`, `--port` and `--host` are baked in; `--allow-remote` is needed with a non-loopback `--host`.

## Events and schedules

There are no CLI subcommands for the event bus or schedules yet. Use the HTTP API (`/events/*`, `/schedules`) or the client SDK; see [http-api.md](http-api.md#events-and-schedules).
