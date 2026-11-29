# Example plugins

Small plugins built only on the public SDK (`sdk/plugin.ts`, published as `pimon/sdk`). Each is
one file; read it top to bottom.

| Example | Shows |
| --- | --- |
| [hello-hook](hello-hook/plugin.ts) | An HTTP route (`GET /plugins/hello-hook/hello`), an agent tool (`hello_time`) and an `agent.turn.after` hook |
| [event-reactor](event-reactor/plugin.ts) | Subscribing to `agent/turn/completed`, updating bus state, publishing a derived event |
| [scheduled-check](scheduled-check/plugin.ts) | A periodic schedule (`ctx.events.scheduler.add`) and a reaction to `schedule/<id>` |

Load one into a running daemon:

```sh
pimon plugin add ./examples/hello-hook/plugin.ts
```

Remove it again with `pimon plugin remove hello-hook`. The examples import the SDK by relative
path (`../../sdk/plugin.ts`); in your own package, import from `pimon/sdk`.

`test/e2e/examples.test.ts` loads all three and checks that they work.

API reference: [docs/reference/sdk.md](../docs/reference/sdk.md) and
[docs/reference/events.md](../docs/reference/events.md).
