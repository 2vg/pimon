# pimon CLI

The `pimon` command controls the local daemon over its HTTP API. Source: `cli/pimon.ts` (entry `cli/bin.mjs`).

Install it from your clone with `bun link`, or run `bun run pimon <args>`. It runs on Node.js 24+.

Most common commands:

```sh
pimon start -d                                     # start the daemon in the background
pimon status                                       # node, agents, plugins, peers
pimon agent create --model <provider/model> --cwd <dir> --prompt "..."
pimon agent watch <id>                             # stream an agent's events
pimon plugin add <path-or-package>                 # load a plugin (hot reload: plugin reload <name> --watch)
```

Full reference: [../docs/reference/cli.md](../docs/reference/cli.md). Run `pimon help` for the built-in summary.
