# Quick start

Get a daemon running and talk to your first agent in about five minutes.

## Prerequisites

- **Node.js 24 or newer** (`node --version`): runs the daemon and CLI
- **[Bun](https://bun.sh)** (`bun --version`): installs dependencies and runs the repo scripts
- **git**
- An API key for a model provider Pi supports (Anthropic, OpenAI, Google, ...)

v0.1 is distributed as a GitHub clone; there is no npm package yet.

## 1. Install

```sh
git clone https://github.com/2vg/pimon
cd pimon
bun install
bun link          # optional: puts `pimon` on your PATH
```

Without `bun link`, replace `pimon` below with `bun run pimon` (it runs from the repository root, so pass absolute paths to `--cwd`).

## 2. Configure provider credentials

Pi reads credentials from environment variables or from `$PIMON_HOME/auth.json` (default `~/.pimon/auth.json`).

**Environment variable** (set it in the shell that starts the daemon):

```sh
export ANTHROPIC_API_KEY=sk-ant-...
```

**Or `auth.json`** (keep it private; the daemon makes `$PIMON_HOME` owner-only on POSIX):

```json
{
  "anthropic": { "type": "api_key", "key": "sk-ant-..." }
}
```

## 3. Start the daemon

```sh
pimon init            # creates ~/.pimon and settings.json ("plugins": [])
pimon start -d        # detached; waits until healthy
pimon status
```

Core runs standalone: no plugins are bundled or enabled by default.

## 4. Run your first agent

Pick a model reference (`<provider>/<model>`):

```sh
pimon models --provider anthropic
```

`pimon models` lists every registered model, whether or not its credentials work.

Create an agent in a working directory and give it a task:

```sh
pimon agent create --model anthropic/claude-sonnet-5-5 --cwd ~/code/demo \
  --prompt "List the files here and summarize the project."
# Created agent agent-1

pimon agent watch agent-1     # stream text, tool calls and turns (Ctrl+C to stop)
```

In the default mode the agent asks before edits and shell commands:

```sh
pimon agent show agent-1                 # pending requests + latest turn
pimon agent approve agent-1 <requestId>
pimon agent deny agent-1 <requestId> --message "Do not touch package.json"
```

Keep the conversation going, or stop it:

```sh
pimon agent send agent-1 "Now add a README section on testing."
pimon agent abort agent-1
pimon agent archive agent-1
```

Modes: `default` (ask before edits and commands), `plan` (read-only), `full` (no prompts). Choose one with `--mode`.

## 5. Stop

```sh
pimon stop
```

## Next steps

- [Configuration](configuration.md): `settings.json`, environment variables, plugins
- [Writing a plugin](../plugins/writing-a-plugin.md)
- [CLI reference](../reference/cli.md)
