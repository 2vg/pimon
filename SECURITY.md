# Security policy

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub Security Advisories:
[github.com/2vg/pimon/security/advisories/new](https://github.com/2vg/pimon/security/advisories/new)

Include:

- the affected version or commit,
- your platform (OS, Node.js version),
- steps to reproduce or a proof of concept,
- the impact you expect.

Please give us a chance to fix the issue before disclosing it publicly.

## Security boundaries at a glance

| In scope | Out of scope (by design) |
|---|---|
| Bypassing the bearer token or the loopback-by-default bind | Anything a plugin does: plugins are trusted, in-process code |
| Agent file tools reaching `$PIMON_HOME` (token, `auth.json`, sessions) | An agent using `bash` in `full` mode, or an approved `bash` command |
| Webhook routes accepting requests without a valid secret or HMAC | Other processes of the same OS user reading `$PIMON_HOME` |
| Untrusted (`agent`/`external`) events choosing a rule's destination or escaping prompt fencing | Prompt injection that an agent follows after reading fenced data |
| The webhook-only listener serving non-`/hook/*` routes | Exposing the admin port to the internet with `allowRemote` |

## Hardening checklist

- Keep the API on loopback. For remote access use a VPN, an SSH tunnel or a TLS reverse proxy, and set `allowRemote` only behind one of them.
- Never expose the admin port. Expose webhooks through a dedicated `webhookPort`, and give every source a `secret` or `hmac`.
- Keep secrets in environment variables (`secretEnv`, peer `tokenEnv`) rather than in files.
- Install only plugins you trust. Pin git installs with `--ref`, and use `--no-install` to review install scripts first.
- For untrusted work, run the daemon as a dedicated OS user or in a container, and avoid `full` mode.
- Set `permissionTimeoutMs` so that abandoned permission requests end as denials.

Details, deployment guidance and the threat model: [docs/concepts/security.md](docs/concepts/security.md).
