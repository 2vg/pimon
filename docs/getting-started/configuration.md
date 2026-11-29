# Configuration

## `$PIMON_HOME` layout

Everything the daemon owns lives in one directory: `$PIMON_HOME`, default `~/.pimon` (or `--home <dir>`).

| Path | Contents |
|---|---|
| `settings.json` | Daemon settings (below) |
| `token` | Bearer token for the API (created on first start, `0600`) |
| `auth.json` | Provider credentials (Pi format) |
| `node-id` | Stable node identifier |
| `peers.json` | Federation peers (`0600`) |
| `daemon.lock` | One daemon per home |
| `host/` | Agent state and Pi session files |
| `events/` | `rules.json`, `agent-rules.json`, `schedules.json`, `sources.json`, `state.json`, `log/*.jsonl` |
| `plugins/<name>/` | Each plugin's data directory (`ctx.dataDir`) |
| `plugins-src/<name>/` | Git checkouts from `pimon plugin install` |
| `logs/daemon.log` | Daemon log (moved to `daemon.log.1` at start when over 5 MB) |

Agents' file tools cannot touch this directory. See [security](../concepts/security.md).

## `settings.json`

Unknown keys pass through untouched (plugins may read their own). Core keys are validated at start; a bad value stops the daemon with a message naming the key.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `host` | string | `127.0.0.1` | Bind address |
| `port` | 1..65535 | `18720` | API port |
| `allowRemote` | boolean | `false` | Required to bind a non-loopback `host` |
| `nodeName` | string | hostname | Name shown to peers |
| `webhookPort` | 1..65535 | off | Separate listener for `/hook/*` only (`0`/unset = off) |
| `webhookHost` | string | `127.0.0.1` | Bind address for `webhookPort` |
| `thinkingLevel` | `off`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max` | Pi's | Default thinking level |
| `defaultSystemPrompt` | string | minimal built-in | Base system prompt for agents without a `replace` prompt; `"pi"` restores Pi's stock coding-agent prompt |
| `pi` | object | | Pi settings for every agent (e.g. `{"compaction": {"enabled": true}}`) |
| `profiles` | array | `[]` | `{match: {model?, metadata?}, pi?, gateReads?}`; every matching profile applies, in order. `model` accepts `*` globs. |
| `idleCloseMs` | ms | `1800000` | Close idle sessions after this (`0` = never) |
| `maxActiveChildren` | int | no cap | Cap on delegated (child) agents |
| `maxRunningTurns` | int | no cap | Turns running at once; approval waits free their slot |
| `onInterrupted` | `fail`\|`resume` | `fail` | What happens to a turn cut off by a crash |
| `maxArchivedAgents` | int | `500` | Archived agents kept (`0` = no cap) |
| `archivedRetentionMs` | ms | 30 days | Archived agents dropped after (`0` = never) |
| `permissionTimeoutMs` | ms | never | Deny unanswered permission requests after this |
| `plugins` | array | `[]` | Plugin entries (below) |
| `peers` | array | | Initial peers, merged into `peers.json` |

Example:

```json
{
  "port": 18720,
  "nodeName": "workstation",
  "idleCloseMs": 600000,
  "maxRunningTurns": 4,
  "profiles": [{ "match": { "model": "anthropic/*" }, "pi": { "compaction": { "enabled": true } } }],
  "plugins": ["./my-plugin.ts", { "module": "my-pimon-plugin", "options": { "verbose": true }, "enabled": true }]
}
```

## Environment variables

Environment variables override `settings.json`.

| Variable | Overrides | Notes |
|---|---|---|
| `PIMON_HOME` | | Home directory (default `~/.pimon`) |
| `PIMON_HOST` | `host` | |
| `PIMON_PORT` | `port` | |
| `PIMON_ALLOW_REMOTE` | `allowRemote` | `1` to allow a non-loopback bind |
| `PIMON_WEBHOOK_PORT` | `webhookPort` | |
| `PIMON_WEBHOOK_HOST` | `webhookHost` | |
| `PIMON_THINKING` | `thinkingLevel` | |
| `PIMON_NODE_NAME` | `nodeName` | |
| `PIMON_PLUGINS` | `plugins` | JSON array, same shape; paths relative to the daemon's working directory (the clone root under `pimon start`). Replaces the list for this run. |

Provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) are read by Pi itself.

## Adding plugins

Plugins are listed in `settings.json` `plugins`. Entries are a string or `{module, options?, enabled?}`. Paths in `settings.json` resolve against `$PIMON_HOME`; anything else loads as an npm package.

The CLI manages the list for you while the daemon runs:

```sh
pimon plugin add ./path/to/plugin.ts            # a file or directory (relative to your cwd)
pimon plugin add my-pimon-plugin                # an npm package resolvable from $PIMON_HOME
pimon plugin install github:owner/repo          # clone into $PIMON_HOME/plugins-src/ and load
pimon plugin install https://example.com/x.git --ref v0.3.0
```

A plugin runs in-process with full daemon privileges; only install code you trust. See the [CLI reference](../reference/cli.md#plugins) and [Writing a plugin](../plugins/writing-a-plugin.md).
