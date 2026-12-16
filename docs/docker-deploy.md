# Deploying Phantom with Docker

How to deploy Phantom to any VM or server you control, using Docker Compose. This is the recommended deployment method.

## How It Works

One `docker compose up -d` builds and starts three containers:

- **phantom** - the AI agent, built from this repo's source, includes the chat-ui SPA
- **phantom-qdrant** - vector memory database
- **phantom-ollama** - local embedding model (nomic-embed-text)

The image includes a pre-built React chat client at `/app/public/chat/`. On every container start, the entrypoint seeds image-bundled public assets (chat SPA, base HTML template, examples) into the `phantom_public` volume. Chat-ui updates ship automatically on rebuild and restart.

All persistent state (config, evolved config, data, public files, repos) lives on named Docker volumes. Rebuilds and restarts preserve it; `docker compose down -v` is the only thing that deletes it.

Put a TLS-terminating reverse proxy (Caddy, nginx, traefik) in front of port 3100 for a public HTTPS URL.

## Prerequisites

1. A VM or server you control. Ubuntu 22.04+ with 2+ vCPU and 4GB+ RAM is a sensible floor; more RAM helps the LLM judge subprocesses during evolution drains.
2. Docker Engine + the compose plugin (`docker compose version` works)
3. SSH access to the machine
4. An `.env` file with your tokens (see below)

## Deploy

```bash
# 1. Install Docker (Ubuntu)
curl -fsSL https://get.docker.com | sh

# 2. Clone the repo
git clone https://github.com/imonlinux/phantom.git && cd phantom

# 3. Configure
cp .env.example .env
# Edit .env: ANTHROPIC_API_KEY, SLACK_BOT_TOKEN, SLACK_APP_TOKEN,
# OWNER_SLACK_USER_ID, PHANTOM_NAME. See "Create the Env File" below.

# 4. Start the stack
docker compose up -d

# 5. Watch first boot (2-3 minutes: image build, Qdrant start,
#    Ollama pulls the ~270MB embedding model, config init)
docker logs -f phantom
```

Health check once the logs go quiet:

```bash
curl -s http://localhost:3100/health | python3 -m json.tool
```

## Create the Env File

`.env.example` documents every variable. The minimum for a Slack-connected Phantom:

```
ANTHROPIC_API_KEY=sk-ant-...
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
OWNER_SLACK_USER_ID=U04ABC123
PHANTOM_NAME=<name>
```

Optional:
```
PHANTOM_MODEL=claude-opus-4-7      # Default. Use claude-sonnet-4-6 for lower cost.
PHANTOM_DOMAIN=example.com         # Enables public URL: https://<name>.example.com
```

The `PHANTOM_MODEL` env var overrides the model at both init time (written to phantom.yaml) and runtime (loadConfig reads it). Changing the model only requires updating .env and restarting the container. For non-Anthropic providers, see [providers.md](providers.md).

## Create a Slack App

Each Phantom instance needs its own Slack app. See [deploy-checklist.md](deploy-checklist.md) Step 2 for the full manifest and setup instructions. The short version:

1. api.slack.com/apps > Create New App > From a manifest
2. Use the YAML manifest from `slack-app-manifest.yaml` (change the name)
3. Install to workspace
4. Copy Bot Token (xoxb-...) from OAuth and Permissions
5. Create App-Level Token (xapp-...) with `connections:write` scope
6. Get the user's Slack member ID

## TLS With Caddy (optional)

For a public HTTPS URL, run Caddy on the host with a Caddyfile like:

```
phantom.example.com {
    reverse_proxy localhost:3100
}
```

Caddy handles the Let's Encrypt certificate automatically. Set `PHANTOM_DOMAIN` (or `PHANTOM_PUBLIC_URL`) in `.env` so Phantom generates matching public URLs for magic links, pages, and the MCP endpoint.

## What Happens On Reboot

Docker is enabled as a systemd service. On reboot:

1. Docker daemon starts automatically
2. Docker restarts all three containers (restart policy: `unless-stopped`)
3. Phantom entrypoint runs: waits for Qdrant, waits for Ollama, verifies the embedding model, starts the agent
4. Your reverse proxy is already up, proxying to localhost:3100

## Updating Phantom

```bash
cd phantom
git pull
docker compose up -d --build phantom
```

This rebuilds the image and restarts only the phantom container. Qdrant and Ollama keep running. Config, data, memory, and evolved state are preserved on named volumes. Data volumes survive rebuilds; never run `docker compose down -v` on a machine you care about.

## Troubleshooting

### Port 3100 in use
Something else is bound to 3100. Stop it or set a different host port with `PORT=3101 docker compose up -d`.

### Containers not on the same network
This happens when containers are started in separate `docker compose up` invocations (e.g., after a failed first attempt). Fix: `docker compose down` then `docker compose up -d`.

### Health check timeout
First-run bootstrap can take 60-90 seconds (embedding model download is ~270MB). If it times out:
```bash
docker logs phantom 2>&1 | tail -30
```

Common causes:
- Qdrant not ready (entrypoint waits 60s, then starts in degraded mode)
- Ollama not ready (entrypoint waits 60s, then starts without embeddings)
- Embedding model still downloading (watch the "Model pull:" log lines)

### Session resume errors after restart
Fixed in v0.15.0. The runtime catches "No conversation found" errors from stale SDK sessions and retries as a fresh session. DMs use thread-scoped sessions, so new messages after a restart create new sessions automatically.

### SSH key conflicts
When a VM is rebuilt on a recycled IP:
```bash
ssh-keygen -R <IP>
```

### Volume permission errors on first boot
Fresh named volumes are root-owned; the entrypoint runs as the non-root `phantom` user (uid 999). If a container crashes with `Permission denied` writing to a volume, pre-chown it:

```bash
docker volume create phantom_phantom_data
docker run --rm -v phantom_phantom_data:/dst alpine chown -R 999:999 /dst
```

Do this for every `phantom_phantom_*` volume before the first `docker compose up`.
