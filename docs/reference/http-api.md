# HTTP & SSE API reference

The daemon serves a JSON API on `http://127.0.0.1:18720` by default. The CLI and the client SDK (`pimon/client`, see [sdk.md](sdk.md)) are thin wrappers over it.

## Basics

- **Auth:** every route needs `Authorization: Bearer <token>`. The token is in `$PIMON_HOME/token` (`pimon token` prints it). Plugin and webhook routes registered with `auth: "none"` check their own credentials.
- **Bodies:** JSON, at most 1 MB. An empty body counts as `{}`.
- **Path segments** are percent-decoded; bad encoding is a `400`.

| Status | When |
|---|---|
| `200` | Success (all routes, including `POST`) |
| `202` | Webhook accepted (`/hook/<name>`) |
| `400` | Malformed JSON, schema mismatch, invalid topic pattern or query parameter |
| `401` | Missing or wrong bearer token |
| `404` | Unknown route, agent, peer, plugin, RPC or permission request |
| `409` | `PATCH /agents/<id>` changing `mcpServers` while a turn runs or waits for approval (nothing in that PATCH applies) |
| `413` | Body too large |
| `503` | `{"error":"starting"}` until startup recovery finishes |
| `500` | Unexpected error |

Errors are `{"error": "<message>"}`.

## Daemon

| Method & path | Description |
|---|---|
| `GET /health` | `pid`, `uptimeS`, agent counts, `slotsInUse`, `liveSessions`, `pendingPermissions`, `outbox`, `rssMb`, `heapUsedMb`, `uncaught`. `?gc=1` runs a GC first (needs `node --expose-gc`). |
| `GET /node` | `id`, `name`, `sdkVersion` (`"0.1.0"`), `apiVersion` (`1`), `plugins`, `peerCount`. |
| `POST /shutdown` | Graceful stop; answers `{"ok":true}` first. |
| `GET /models[?provider=<id>]` | Registered models: `provider`, `id`, `ref`, `name`, `reasoning`, `contextWindow`, `maxTokens`, `input`. |

## Agents

| Method & path | Body / query | Description |
|---|---|---|
| `GET /agents` | `?all=1` | Agents, most recently updated first; `all=1` includes archived. |
| `POST /agents` | `CreateAgentInput` | Create. `model` is required; also `cwd`, `workspaceId`, `parentId`, `title`, `background`, `prompt`, `metadata`, `labels`, `modeId`, `thinkingLevel`, `systemPrompt`, `systemPromptBase`, `compaction`, `gateReads`, `disabledTools`, `skillPaths`, `mcpServers`, `options`. `mcpServers` (HTTP `{url, headers?}` or `{type:"stdio", command, args?, env?}` by name) stays in daemon memory only: never saved or returned; values with `$` or a leading `!` are a `400`; a stdio server inherits the daemon's environment plus `env`. |
| `GET /agents/<id>` | | Info plus `session` and `timeline`. |
| `PATCH /agents/<id>` | `UpdateAgentInput` | Change model, mode, thinking level, cwd, title, labels, `systemPromptBase` (`null`: back to the daemon default), `mcpServers` (replaces all; `null`/`{}` removes; the same servers are a no-op; a change reopens the session, `409` mid-turn with no field of the PATCH applied), etc. |
| `DELETE /agents/<id>` | | Delete for good. Idempotent: `{"deleted": false}` if already gone. |
| `GET /agents/<id>/timeline` | | Entries of the latest turn. |
| `GET /agents/<id>/messages` | | Full conversation messages. |
| `POST /agents/<id>/send` | `{text, behavior?, images?}` | `behavior`: `steer` (default), `queue`, `interrupt`. Returns `{ok, turnId?}`. |
| `POST /agents/<id>/abort` | | Stop the running turn. |
| `POST /agents/<id>/archive` | | Returns `{archivedAt}`. |
| `POST /agents/<id>/unarchive` | | Returns the agent. |
| `POST /agents/<id>/permissions/<requestId>` | `{behavior: "allow"\|"deny", message?, updatedInput?}` | Answer a pending request (404 if not pending). Allowing a `kind: "question"` request needs `updatedInput` (see below); without it the answer is a `400` and the request stays pending. |
| `GET /agents/stream` | `?agentId=<id>` | **SSE** of live agent events, `event: <type>` (see below). |

`/agents/stream` event types: `created`, `updated`, `archived`, `closed`, `deleted`, `status`, `turn.started`, `turn.ended`, `permission.requested`, `permission.resolved`, `timeline`, `delta`, `thinking`, `tool.start`, `tool.end`, `message.end`. It has no ids and no replay; re-read `GET /agents/<id>` after reconnecting.

### Questions (`ask_user`)

Every agent (except `background` ones, or with `"ask_user"` in `disabledTools`) has a built-in `ask_user` tool to ask the person 1-4 questions. A call becomes a pending request with `kind: "question"`, `name: "ask_user"`, `title` = the first line of the first question (at most 160 characters), and `input.questions`: `[{question, header, options: [{label, description?}], multiSelect, allowOther}]` (defaults filled in: `options: []`, `multiSelect: false`, `allowOther: true`). Headers are trimmed, 1-40 characters on one line without `=`, and unique within a call; a call with duplicate headers or other invalid input fails at once, with no request.

- It is asked in every mode (`full` does not skip it, `plan` does not deny it). An `agent.permission.decide` hook may `deny` or `ask`, but its `allow` is ignored.
- Answer: `{"behavior": "allow", "updatedInput": {"answers": {"<header>": "<text>"}}}` with at least one of the request's headers. Unknown headers are dropped and each answer is cut at 10,000 characters; `permission.resolved` carries the request's `input` plus the kept `answers`. The model gets each header, question and answer (`(no answer)` for the ones left out). An answer is one string per header: join several picks of a `multiSelect` question into it. `allowOther: false` is a hint for UIs; Core only checks that headers are known and values are strings.
- Dismiss: `{"behavior": "deny", "message"?}`; the model is told the message, or that the user dismissed the question.
- Abort, `permissionTimeoutMs`, close and restart end a pending question like any other request.

## Plugins and RPC

| Method & path | Body | Description |
|---|---|---|
| `GET /plugins` | | Managed plugins: `name`, `spec`, `enabled`, `loaded`, `source`, `version`, `reloads`, `error`, ... |
| `POST /plugins` | `{module, options?, enabled?}` | Add and load (persisted to `settings.json`). |
| `DELETE /plugins/<name>` | | `{removed}` |
| `POST /plugins/<name>/enable` · `/disable` · `/reload` | | Toggle or hot-reload. |
| `* /plugins/<name>/...` | | Routes a plugin registers with `ctx.http.route` (JSON or SSE). |
| `POST /rpc/<method>` | any JSON | Call a plugin RPC (`ctx.rpc.handle`). 404 if unknown. |

## Events and schedules

| Method & path | Body / query | Description |
|---|---|---|
| `POST /events/publish` | `{topic, payload?}` | Publish with `source: "api"`, `trust: "owner"`. `topic` must not contain `+` or `#`. |
| `GET /events/log` | `?topic=<pattern>&since=<ms>&limit=<1..10000>` | Persisted bus events (default limit 200). |
| `GET /events/stream` | `?topic=<pattern>` (default `#`), `?after=<id>`, `?since=<ms>` | **SSE** of bus events: `id: <event id>`, `event: bus`. |
| `GET /events` | | **SSE** of host log lines (what `pimon logs -f` reads). Not bus events. |
| `GET /schedules` | | All schedules. |
| `POST /schedules` | `ScheduleInput` | Add or replace (see [runtime-and-events](../concepts/runtime-and-events.md#timers-and-schedules)). |
| `DELETE /schedules/<id>` | `?owner=<agentId>` | `{removed}` |

### Replay on `/events/stream`

Reconnect with `Last-Event-ID: <last id>` (or `?after=<id>`, or `?since=<epoch ms>`) and the daemon first replays what you missed (up to 1000 events, from the in-memory ring or the on-disk log of the last 7 days), then continues live with no duplicates.

If the replay may be incomplete, one `gap` frame comes first:

```
event: gap
data: {"reason":"unknown-id"}
```

| `reason` | Meaning |
|---|---|
| `unknown-id` | The id is no longer in the log: no replay, live events only |
| `truncated` | More than 1000 missed: the latest 1000, then live |

All SSE streams send a `: keepalive` comment every 20 s. A client that stops reading (over 1 MB buffered) is disconnected.

## Peers and federation

| Method & path | Description |
|---|---|
| `GET /peers` | Peers with `status`, `latencyMs`, `nodeName`, ... (tokens never exposed). |
| `POST /peers` | `{name, url, token? \| tokenEnv?, enabled?, bridgeEvents?}`; persisted to `peers.json`. |
| `DELETE /peers/<name>` | `{removed}` |
| `POST /peers/<name>/ping` | Refresh and return the peer's status. |
| `GET /peers/<name>/health` · `/models[?provider=]` | Proxied to the peer. |
| `POST /peers/<name>/rpc/<method>` | Proxied plugin RPC. |
| `GET\|POST /peers/<name>/agents` | List (`?all=1`) or create on the peer. |
| `GET\|PATCH\|DELETE /peers/<name>/agents/<id>` | Proxied agent read/update/delete. |
| `POST /peers/<name>/agents/<id>/send` · `abort` · `archive` · `unarchive` · `permissions/<requestId>` | Proxied agent actions. |
| `GET /peers/<name>/agents/stream[?agentId=]` | Proxied **SSE** agent events. |
| `GET /federation/agents[?all=1]` | `{agents: [{peer, agent}], errors}` across this daemon (`peer: "local"`) and all enabled peers. |
| `GET /federation/models[?provider=]` | `{models: [{peer, model}], errors}` across this daemon (`peer: "local"`) and all enabled peers. |

## Webhook listener

`POST /hook/<name>` is served for each `webhook` source in `events/sources.json` (no bearer token; the source's secret or HMAC is checked; body at most 64 KB; answers `202`). With `webhookPort` set, a second listener serves **only** `/hook/*` and the admin port stops serving them. See [security](../concepts/security.md#webhooks).
