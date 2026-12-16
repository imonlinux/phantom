# Slack transports: Socket Mode vs the HTTP receiver

This doc explains the two Slack transports Phantom can run, and why
self-hosted deployments should use Socket Mode.

If you are setting up Phantom for the first time on a single Slack
workspace you own, you do NOT need the HTTP transport. The Socket Mode
flow documented in [getting-started.md](getting-started.md) covers that
path.

## The two transports

`SLACK_TRANSPORT` selects which receiver Phantom runs at startup. The
read happens once at boot via
[`readSlackTransportFromEnv`](../src/channels/slack-channel-factory.ts):

| Value | Receiver | Source of bot token | Use case |
|---|---|---|---|
| (unset) or `socket` | `SlackChannel` (Socket Mode) | `channels.yaml` | Self-hosted, single workspace |
| `http` | `SlackHttpChannel` (Bolt ExpressReceiver) | metadata gateway | A centrally-managed multi-tenant host |

The factory at
[`createSlackChannel`](../src/channels/slack-channel-factory.ts) is the
only place the dispatch happens. Once the receiver is constructed, the
rest of Phantom (channel router, agent runtime, evolution engine)
treats both transports as one Slack channel.

## What `SLACK_TRANSPORT=http` expects

When the agent starts with `SLACK_TRANSPORT=http`:

1. The factory calls
   [`MetadataIdentityFetcher.get()`](../src/config/identity-fetcher.ts).
   The fetcher GETs `http://169.254.169.254/v1/identity` (a link-local
   metadata gateway address that a host-level provisioning daemon is
   expected to serve).
2. The response body is parsed against a `TenantIdentity` shape with
   mandatory fields `tenant_id`, `tenant_slug`, `region`, `host_id`,
   `env`. The optional `slack` subfield carries the per-install Slack
   identity.
3. If the `slack` subfield is missing, the factory throws with the
   message `SLACK_TRANSPORT=http requires a Slack install in
   /v1/identity.slack; got none. Run the OAuth flow via phantom-control
   or revert to SLACK_TRANSPORT=socket.` This is fail-loud-on-startup
   behaviour: a misconfigured boot returns a clear error so the
   operator does not chase silent message drops.
4. The factory calls
   [`MetadataSecretFetcher.get("slack_bot_token")`](../src/config/metadata-fetcher.ts)
   and `MetadataSecretFetcher.get("slack_gateway_signing_secret")` in
   parallel. These hit `http://169.254.169.254/v1/secrets/<name>`.
   Each value is cached for 60 seconds with `If-None-Match` ETag
   refresh, so a 304 reply extends the cache window without
   re-disclosing plaintext. Plaintext is never logged; error messages
   carry the secret name and HTTP status only.
5. The factory constructs `SlackHttpChannel` with the bot token,
   gateway signing secret, team id, installer user id, team name, and
   listen port. The channel mounts `/slack/events`,
   `/slack/interactivity`, and `/slack/commands` on the Phantom HTTP
   server (the same port that serves `/health`, `/chat`, and `/mcp`).

The receiver mounts a guard middleware that verifies the gateway HMAC
and asserts the parsed `team_id` matches the installer team id. Failed
verification returns 401; foreign team id returns 403.

## Status in this fork

The transport code ships here and works, but the infrastructure it
was built for (the host-level metadata gateway, the centralized
gateway that forwards Slack events, the OAuth install wizard) lived in
the upstream project's private cloud repositories and is not part of
this repo. Nobody operating this fork runs that stack.

Practical consequences:

- **Use Socket Mode.** Every documented setup path in this repo
  (getting-started, deploy-checklist, docker-deploy) uses Socket Mode
  with tokens in `channels.yaml` / `.env`.
- The HTTP receiver remains useful in exactly one scenario: you build
  your own host-level provisioning daemon that serves the
  `/v1/identity` and `/v1/secrets/*` metadata endpoints described
  above. The contracts are documented by the code in
  `src/config/identity-fetcher.ts` and `src/config/metadata-fetcher.ts`.
- Bot token rotation under the HTTP transport requires a process
  restart; there is no hot-reload. Socket Mode picks up token changes
  the same way (restart).

## Failure modes

| Symptom | Likely cause | Mitigation |
|---|---|---|
| Phantom logs `auth.test returned no user_id; bot token may be revoked` at boot | Bot token revoked by the workspace owner | Re-install the app, update the token, restart |
| Phantom logs `SLACK_TRANSPORT=http requires a Slack install in /v1/identity.slack; got none` | Boot with `SLACK_TRANSPORT=http` but no metadata gateway present | Revert to `SLACK_TRANSPORT=socket` (the default) |
| Receiver returns 401 to forwarded events | Gateway signing secret mismatch | Restart so it re-fetches the secret from the metadata gateway |
| Receiver returns 403 to forwarded events | Event for a different team_id | Check the forwarding gateway's tenant lookup |

## See also

- [getting-started.md](getting-started.md) for the Socket Mode setup flow.
- [security.md](security.md) for the broader auth/secrets posture.
