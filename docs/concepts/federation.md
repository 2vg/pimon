# Federation

Every pimon daemon is a peer. There is no central server: a daemon registers other daemons by URL and bearer token, then proxies agent, model, RPC and event calls to them. Typical setups: a laptop driving agents on a home server, or a GPU box serving models to a team.

```
laptop (pimon) ──HTTPS + token──▶ server (pimon)
     ▲                                  │
     └──── bridged events: peer/server/... ┘
```

Peering is one-directional: each side that wants to call the other adds it as a peer.

## Registering a peer

On the remote machine, print its URL and token:

```sh
pimon token
```

On the local machine, add it:

```sh
pimon peer add server https://server.example.ts.net:18720 --token <token>
# or keep the token out of shell history and config files:
pimon peer add server https://server.example.ts.net:18720 --token-env SERVER_PIMON_TOKEN

pimon peer list --ping
```

Peers are stored in `$PIMON_HOME/peers.json` (`0600`). You can also list them in `settings.json` `peers` (merged at start) or `POST /peers`:

```json
{ "peers": [{ "name": "server", "url": "https://server.example.ts.net:18720", "tokenEnv": "SERVER_PIMON_TOKEN", "bridgeEvents": ["agent/turn/#"] }] }
```

Names match `[a-z0-9][a-z0-9._-]*`; URLs must be `http:` or `https:`. The daemon logs a warning for plain `http:` to anything but localhost.

## Remote agents

Every agent command takes `--peer`:

```sh
pimon agent create --peer server --model anthropic/claude-sonnet-5-5 --cwd /srv/repos/app
pimon agent watch agent-4 --peer server
pimon peer agents            # federated list: local + all enabled peers
pimon peer models server     # models available on the peer
```

From a plugin, `ctx.peers.agents(name)` returns a proxy: an async subset of `ctx.agents` (`list`, `get`, `create`, `update`, `send`, `archive`, `unarchive`, `delete`, `abort`, `answerPermission`, `subscribe`):

```ts
const remote = ctx.peers.agents("server");
const agent = await remote.create({ model: "anthropic/claude-sonnet-5-5", cwd: "/srv/repos/app" });
await remote.send(agent.id, "Run the test suite and report failures.");
const off = remote.subscribe((event) => { if (event.type === "turn.ended") ctx.log(`remote turn ${event.outcome.kind}`); }, { agentId: agent.id });
```

Subscriptions end automatically when the plugin stops or reloads. Other peer calls: `ctx.peers.list()`, `ping(name)`, `models(name)`, `rpc(name, method, input)`, `publish(name, topic, payload)`.

`cwd` is a path on the peer; tools and files run there, not locally.

## Event bridging

With `bridgeEvents` (CLI: `--bridge agent/turn/#,build/#`), the local daemon subscribes to those topic patterns on the peer's `/events/stream` and republishes each event locally as:

```
topic:   peer/<name>/<remote topic>
trust:   external
payload: { peer, remoteEventId, remoteTopic, remoteTrust, remoteTimestamp, payload }
```

- Bridged events are always `trust: external`, so rules fence them as data when they wake an agent.
- Events whose remote topic already starts with `peer/` are never re-bridged (no loops across three or more nodes).
- The bridge reconnects with `Last-Event-ID`; `gap` frames are logged.

React to them like any other event, for example a rule on `peer/server/agent/turn/failed`.

## Networking

The API token grants full control of every agent on that daemon, including shell and file access. Never expose the admin port to the internet.

Recommended, in order:

1. **Tailscale or WireGuard.** Bind to the VPN address: set `"host": "100.x.y.z"` and `"allowRemote": true` (or `pimon start --host 100.x.y.z --allow-remote`).
2. **SSH tunnel.** Keep the remote bound to loopback and forward it: `ssh -N -L 18730:127.0.0.1:18720 server`, then add the peer as `http://127.0.0.1:18730`.
3. **TLS reverse proxy** (Caddy, nginx) in front of a loopback-bound daemon, with `https://` peer URLs.

Binding any non-loopback address without `allowRemote: true`, `PIMON_ALLOW_REMOTE=1` or `--allow-remote` is refused at start. See [security](security.md).
