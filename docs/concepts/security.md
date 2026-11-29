# Security

pimon runs agents that can execute shell commands and edit files. Its job is to keep the control plane closed and to make policy enforceable. It is not a sandbox.

## Threat model

| Asset | Protection | Not protected |
|---|---|---|
| `$PIMON_HOME` (token, `auth.json`, sessions, plugin state) | File tools (`read`, `write`, `edit`, `grep`, `find`, `ls`, any path-taking tool) are denied there in every mode, including `full` | **`bash`**: a shell command can read or write anything the OS user can |
| Admin API | Loopback bind by default; `Authorization: Bearer <token>` (constant-time compare) | Other processes of the same OS user (they can read `token`) |
| Webhooks | Per-source secret or HMAC over the raw body; optional dedicated port | A leaked webhook secret. Payloads arrive as `trust: external` and are fenced as data, but an agent may still act on them |
| Plugins | Loaded only from your `settings.json` | Nothing: plugins are trusted code |

## Network exposure

- The API binds `127.0.0.1` by default.
- Any other address needs an explicit opt-in: `"allowRemote": true`, `PIMON_ALLOW_REMOTE=1`, or `--allow-remote`. Without it the daemon refuses to start; with it, it logs a warning.
- Put a remote daemon behind a VPN (Tailscale, WireGuard), an SSH tunnel, or a TLS reverse proxy. See [federation](federation.md#networking).

## Token and file permissions

- `token` is 24 random bytes (hex), created on first start.
- On POSIX, `$PIMON_HOME` is forced to `0700` and `token` to `0600` at every start; `peers.json` is written `0600`.
- On Windows, POSIX modes are not applied; the home inherits your user profile's NTFS permissions. Keep `$PIMON_HOME` inside your profile and do not share it.

## Plugins are trusted

A plugin runs in the daemon process with full privileges: it can read the token, spawn processes, and register unauthenticated routes. There is no plugin sandbox.

- Install only code you trust.
- `pimon plugin install <git URL>` clones the repository and installs its dependencies (`bun install --production` under Bun, otherwise `npm ci`/`npm install --omit=dev`), which **executes package install scripts**. Use `--no-install` to skip them and review first.
- Pin a ref (`--ref <tag|commit>`) for reproducible installs.

## Tools and the daemon home

File tools resolve paths exactly as Pi does (`~`, `@`, `file://`, symlinks, Windows `/c/...` forms) and re-check right before the file operation, so `..` and symlinks cannot escape. `grep`/`find` rooted above `$PIMON_HOME` (your home directory, `/`) are refused, since they would recurse into it. A plugin may open specific directories inside its own `ctx.dataDir` with `protectedExceptions`.

This guard does **not** inspect `bash`. A `full`-mode agent can read `$PIMON_HOME` through the shell; in `default` mode every `bash` call asks first, but approving without reading the command is the same thing.

For untrusted work (reading outside issues or PRs, running unknown repositories):

- Run the daemon as a **dedicated OS user**, or in a container or VM with only the work directory mounted.
- Use `default` or `plan` mode, not `full`. Keep any auto-approve policy (an `agent.permission.decide` hook) narrow.
- Set `permissionTimeoutMs` so abandoned requests end as denials instead of holding sessions open.

## Webhooks

1. Set `"webhookPort": 18721` (and `webhookHost` if needed). That listener serves only `/hook/*`, with tighter body (64 KB) and timeout limits; the admin port stops serving `/hook/*`.
2. Point your tunnel (cloudflared, ngrok, Tailscale Funnel) at the **webhook port only**. Never expose the admin port.
3. Authenticate every source. For GitHub, use `hmac` with `secretEnv` so the secret stays out of files:

   ```json
   { "sources": [{ "name": "gh", "type": "webhook", "options": {
     "hmac": { "header": "x-hub-signature-256", "secretEnv": "GITHUB_WEBHOOK_SECRET", "algorithm": "sha256", "prefix": "sha256=" }
   } }] }
   ```

   If the variable is unset, that source does not start and `source/failed` is published.
4. Decide with rules which agent (if any) a `webhook/gh` event wakes.

## Logs

- `logs/daemon.log` is appended to and also written to stdout. At start, a log over 5 MB moves to `daemon.log.1`.
- For long-running hosts, rotate with `logrotate` and `copytruncate` (the daemon never reopens the file), or let journald capture stdout.
- The event log (`events/log/*.jsonl`) is pruned after 30 days; archived agents after 30 days or beyond 500.

## Running as a service

The daemon is crash-only: a supervisor only needs "restart on failure". A second daemon on the same home is refused by `daemon.lock`.

```sh
pimon service install     # systemd user unit / launchd agent / Windows Scheduled Task "PimonDaemon"
pimon service status
pimon service uninstall
```

`pimon service print` shows the generated file. On Windows there is no SIGTERM, so a forced stop is an immediate kill; state is written as it changes and the next start recovers (interrupted turns follow `onInterrupted`).

## Reporting vulnerabilities

See [SECURITY.md](../../SECURITY.md).
