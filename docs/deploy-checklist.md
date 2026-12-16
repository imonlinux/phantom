# Phantom Deployment Checklist

Step-by-step guide to deploy a Phantom agent on a fresh VM.

## Prerequisites

Before you start, you need:

1. **A VM or server** (any provider; Ubuntu 22.04+, 2+ vCPU, 4GB+ RAM). See [docker-deploy.md](docker-deploy.md).
2. **An Anthropic API key** (sk-ant-...)
3. **A Slack workspace** where the user is a member

## Step 1: Provision a VM

Use your provider of choice. A $5-20/month instance is enough to start.

- Pick a hostname you can point DNS at (e.g., `phantom.example.com`), or plan to use the raw IP for local-only use.
- Note the IP address from the output.
- Verify SSH access: `ssh root@<IP>` (or your admin user).

## Step 2: Create a Slack App for This User

Each user gets their own Slack app. This takes 30 seconds:

1. Go to https://api.slack.com/apps
2. Click **Create New App** > **From an app manifest**
3. Select the workspace
4. Switch to the **YAML** tab
5. Paste this manifest (change the name for each user):

```yaml
display_information:
  name: <Users Name> Phantom
  description: Your AI co-worker
  background_color: "#22D3EE"

features:
  bot_user:
    display_name: Phantom
    always_online: true
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false

oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - channels:history
      - channels:read
      - chat:write
      - chat:write.public
      - groups:history
      - im:history
      - im:read
      - im:write
      - reactions:read
      - reactions:write
      - users:read
      - team:read
      - users.profile:read

settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.channels
      - message.groups
      - message.im
      - reaction_added
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

6. Click **Create**
7. Click **Install to Workspace** > **Allow**
8. Copy the **Bot User OAuth Token** (xoxb-...) from **OAuth & Permissions**
9. Go to **Basic Information** > **App-Level Tokens** > **Generate Token and Scopes**
   - Name: `socket`
   - Add scope: `connections:write`
   - Click **Generate**
   - Copy the **App Token** (xapp-...)

Note: Do NOT use apostrophes in the app name (e.g., use "Janes Phantom" not "Jane's Phantom")

## Step 3: Get the User's Slack ID

The user clicks their profile in Slack > three dots > **Copy member ID**

Or you find it in the Slack admin panel.

Format: `U` followed by alphanumeric characters (e.g., `UKWMQ41F0`)

## Step 4: Create the Env File

Clone the repo on the VM (or on your machine and copy it over), then create `.env` from the template:

```bash
git clone https://github.com/imonlinux/phantom.git && cd phantom
cp .env.example .env
```

Fill in:

```
ANTHROPIC_API_KEY=sk-ant-your-api-key
SLACK_BOT_TOKEN=xoxb-their-bot-token
SLACK_APP_TOKEN=xapp-their-app-token
OWNER_SLACK_USER_ID=UTHEIR_USER_ID
PHANTOM_NAME=<name>
```

No channel ID needed. Phantom will DM the user directly.

## Step 5: Fix SSH Key (if needed)

If the IP was previously used by another VM, SSH will reject the connection:

```bash
ssh-keygen -R <IP_ADDRESS>
```

## Step 6: Deploy Phantom

```bash
# 1. Install Docker (skip if already present)
curl -fsSL https://get.docker.com | sh

# 2. Start the stack (builds the agent image from source)
docker compose up -d

# 3. Wait for first boot (2-3 minutes)
docker logs -f phantom
```

## Step 7: Verify

Check the logs from Step 6. You should see:

```
[phantom] Config loaded: <name> (<model>, effort: <effort>)
[roles] Loaded role: Software Engineer (swe)
[phantom] Database ready
[memory] Memory system initialized successfully.
[evolution] Engine initialized (v0)
[mcp] MCP server initialized (in-process dynamic tools wired to agent)
[phantom] Slack channel registered
[onboarding] Onboarding prompt injected into agent runtime
[phantom] HTTP server listening on port 3100
[slack] Connected as <@BOT_ID>
[slack] Socket Mode connected
[onboarding] Profiled owner: <User Name> (<Title>)
[onboarding] Introduction sent as DM to user <USER_ID>
[phantom] <name> is ready.
```

Key things to verify:
- "Profiled owner" shows the correct user's name and title
- "Introduction sent as DM" confirms the first message was sent
- No errors in the logs

Also verify the health endpoint:

```bash
curl -s http://localhost:3100/health | python3 -m json.tool
```

Should show: status ok, Slack true, Qdrant true, Ollama true, evolution generation 0. If you put a reverse proxy in front, verify `https://<your-domain>/health` answers too.

## Step 8: Confirm with the User

The user should have received a personalized DM from Phantom. Ask them to reply and verify the agent responds.

## Troubleshooting

| Issue | Fix |
|-------|-----|
| SSH key rejection | `ssh-keygen -R <IP>` |
| Docker pull fails | Retry, or check Docker Hub rate limits |
| Ollama model pull slow | Wait, it's a 270MB download |
| Slack not connecting | Check bot token and app token are correct |
| No DM received | Check OWNER_SLACK_USER_ID is correct |
| Health endpoint 502 | Phantom may still be starting, wait 30 seconds |
| "Already initialized" on init | Remove config files and restart the container |
| Volume permission denied | Pre-chown named volumes to uid 999 (see docker-deploy.md) |
| TLS cert failure | Let's Encrypt rate limit. Use a different hostname or wait. |

## MCP Tokens

The first boot initializes MCP tokens and prints them to the container log. To create one explicitly:

```bash
docker exec phantom bun run phantom token create --client claude-code --scope operator
```

This is used to connect from Claude Code:

```json
{
  "mcpServers": {
    "phantom": {
      "type": "http",
      "url": "https://<your-domain>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

## Chat UI

Docker deploys get the chat client automatically: the image ships a pre-built chat-ui SPA, and the entrypoint seeds it into the `phantom_public` volume on every start. No manual step is needed.

For bare-metal (non-Docker) runs, build it manually:

```bash
cd phantom/chat-ui
bun install --frozen-lockfile
bun run build
cp -r dist/* ../public/chat/
```

## Updating a Deployed Phantom

```bash
cd phantom
git pull
docker compose up -d --build phantom
```

The rebuild does not touch `.env`, config volumes, or data volumes. The agent's evolved configuration and memory are preserved.
