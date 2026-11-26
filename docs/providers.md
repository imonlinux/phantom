# Provider Configuration

Phantom routes every LLM query (the main agent and every evolution judge) through the Claude Agent SDK as a subprocess. By setting environment variables that the bundled `cli.js` already honors, you can point that subprocess at any Anthropic Messages API compatible endpoint without changing a line of code.

The `provider:` block in `phantom.yaml` is a small config surface that translates into those environment variables for you.

## Supported Providers

| Type | Base URL | API Key Env | Notes |
|------|----------|-------------|-------|
| `anthropic` (default) | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` | Claude Opus, Sonnet, Haiku |
| `zai` | `https://api.z.ai/api/anthropic` | `ZAI_API_KEY` | GLM-5.1 and GLM-4.5-Air, roughly 15x cheaper than Opus |
| `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | 100+ models through a single key |
| `vllm` | `http://localhost:8000` | none | Self-hosted OpenAI-compatible inference |
| `ollama` | `http://localhost:11434` | none | Local GGUF models, zero API cost |
| `litellm` | `http://localhost:4000` | `LITELLM_KEY` | Local proxy bridging OpenAI, Gemini, and others |
| `custom` | (you set it) | (you set it) | Any Anthropic Messages API compatible endpoint |

## Quick Reference

### Anthropic (default)

No configuration needed. Existing deployments continue to work unchanged.

```yaml
# phantom.yaml
model: claude-opus-4-7
# No provider block = defaults to anthropic
```

```bash
# .env
ANTHROPIC_API_KEY=sk-ant-...
```

### Z.AI / GLM-5.1

Z.AI provides an Anthropic Messages API compatible endpoint at `https://api.z.ai/api/anthropic`. Phantom ships with a `zai` preset that points there automatically. Get a key at [docs.z.ai](https://docs.z.ai/guides/llm/glm-5).

```yaml
# phantom.yaml
model: glm-5.3-flash
provider:
  type: zai
  api_key_env: ZAI_API_KEY
```

```bash
# .env
ZAI_API_KEY=<your-zai-key>
```

Both the main agent and every helper role route through Z.AI. `model` is the id Z.AI serves.

### Ollama (local, free)

Run any GGUF model on your own GPU. No API key needed.

```yaml
# phantom.yaml
model: qwen3-coder:32b
provider:
  type: ollama
```

Ollama must be running at `http://localhost:11434` (the preset default). The model must support function calling to work with Phantom's agent loop.

### vLLM (self-hosted)

For organizations running their own inference clusters.

```yaml
# phantom.yaml
model: your-model-name
provider:
  type: vllm
  base_url: http://your-vllm-server:8000
  timeout_ms: 300000  # local models can be slow on first call
```

Start vLLM with `--tool-call-parser` matching your model for tool use to work.

### OpenRouter

Access 100+ models through a single OpenRouter key.

```yaml
# phantom.yaml
model: anthropic/claude-sonnet-4.5
provider:
  type: openrouter
  api_key_env: OPENROUTER_API_KEY
```

### LiteLLM (proxy)

Run a local LiteLLM proxy to bridge OpenAI, Gemini, and other formats.

```yaml
# phantom.yaml
model: openai/gpt-4o-mini
provider:
  type: litellm
  api_key_env: LITELLM_KEY
  # base_url defaults to http://localhost:4000
```

### Custom endpoint

For any Anthropic Messages API compatible proxy (LM Studio, custom internal gateways, etc.).

```yaml
# phantom.yaml
model: your-model-name
provider:
  type: custom
  base_url: https://your-proxy.internal/anthropic
  api_key_env: YOUR_CUSTOM_KEY_ENV
```

## Configuration Fields

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `type` | enum | `anthropic` | One of the supported provider types |
| `base_url` | URL | preset default | Override the endpoint URL |
| `api_key_env` | string | preset default | Name of the env var holding the credential |
| `model_mappings.opus` | string | none | Used by the CLI for the alias names in subagent frontmatter. Not used by Phantom's own calls |
| `model_mappings.sonnet` | string | none | Used by the CLI for the alias names in subagent frontmatter. Not used by Phantom's own calls |
| `model_mappings.haiku` | string | none | Used by the CLI for the alias names in subagent frontmatter. Not used by Phantom's own calls |
| `disable_betas` | boolean | preset default | Sets `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`. Defaulted true for every non-anthropic preset. |
| `timeout_ms` | number | none | Sets `API_TIMEOUT_MS` for slow local inference |

## Environment Variable Overrides

For operators who prefer env variables over YAML edits:

| Variable | Effect |
|----------|--------|
| `PHANTOM_PROVIDER_TYPE` | Override `provider.type` (validated against the supported values) |
| `PHANTOM_PROVIDER_BASE_URL` | Override `provider.base_url` (validated as a URL) |
| `PHANTOM_MODEL` | Override `config.model` |

These are applied on top of the YAML-loaded config during startup.

## How It Works

The Claude Agent SDK runs as a subprocess. The SDK's bundled `cli.js` reads `ANTHROPIC_BASE_URL` and the `ANTHROPIC_DEFAULT_*_MODEL` aliases at call time. When `ANTHROPIC_BASE_URL` points at a non-Anthropic host, all Messages API requests go there instead.

The `provider:` block is translated into those environment variables by `buildProviderEnv()` in [`src/config/providers.ts`](../src/config/providers.ts). The resulting map is merged into the main agent query and every helper query, so changing providers flips all of them in lockstep.

## Which model id to use

Set `model:` to the provider's own id: `claude-opus-4-7` on Anthropic, `glm-5.3-flash` on Z.AI, the id your endpoint serves elsewhere.

The bundled `cli.js` applies two conservative defaults for a name it does not recognize: an effort of `max` is sent as `high`, and the context window is assumed to be 200,000 tokens. For a model with a larger window, add a `[1m]` suffix:

```yaml
model: glm-5.4[1m]
```

The suffix declares a one-million-token context window and is stripped before the request, so the wire name stays `glm-5.4`.

Subagent frontmatter can still use the short alias names (`opus`, `sonnet`, `haiku`). `provider.model_mappings` resolves those aliases for the CLI. Phantom's own calls never use it.

## Roles

Five call sites use a model: the main agent itself, and four helpers. Each helper role can pin its own model, effort, and timeout. Any key a role leaves out inherits the top-level value.

| Role | Covers | `model` default | `effort` default | `timeout_seconds` default |
|---|---|---|---|---|
| `main` | The agent itself (two call sites) | top-level `model` | top-level `effort` | none, the session timeout applies |
| `gate` | Per-session fire-or-skip decision | top-level `model` | top-level `effort` | 120 |
| `reflector` | One memory drain | top-level `model` | top-level `effort` | 900 |
| `judge` | The contrast judge | top-level `model` | top-level `effort` | 180 |
| `utility` | Scheduler description parser, session titles | top-level `model` | top-level `effort` | 120 |

A production Z.AI deployment runs every role on the main model and dials effort per role:

```yaml
model: glm-5.3-flash
effort: max

roles:
  gate:      { effort: low,    timeout_seconds: 120 }
  reflector: { effort: high,   timeout_seconds: 900 }
  judge:     { effort: medium, timeout_seconds: 180 }
  utility:   { effort: low,    timeout_seconds: 120 }
```

On Anthropic, set a cheap gate and judges so helpers do not run on Opus:

```yaml
model: claude-opus-4-7
effort: max
roles:
  gate:      { model: claude-haiku-4-5,  effort: low }
  judge:     { model: claude-sonnet-4-6, effort: low }
  utility:   { model: claude-haiku-4-5,  effort: low }
```

A fresh install with no `roles` block runs every role on the main model at the main effort. Top-level `judge_model` is deprecated; `roles.judge.model` replaces it.

Roles can also be set on the Settings page under "Models and cost". Those saves apply without a restart and warn if a role would send a Claude id to a non-Anthropic provider.

## Troubleshooting

**Phantom responds but the logs show Claude-shaped costs.**
The bundled `cli.js` calculates `total_cost_usd` from its local Claude pricing table based on the model name string. Cost reporting is not provider-aware, so the logged cost will look like Claude pricing even when the request went to Z.AI or another provider. The actual charge on your provider's bill will differ.

**Third-party proxy rejects a beta header.**
`disable_betas: true` is already the default for every non-anthropic preset, which sets `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`. If you still see beta header errors, explicitly set `disable_betas: true` on your provider block to make sure it overrides any custom `disable_betas: false`.

**Tool calls fail with small local models.**
Phantom's tool system assumes strong function-calling capability. Models like Qwen3-Coder and GLM-5.1 handle it well; smaller models often fail on complex multi-step tool chains. Test with a strong model first, then drop down.

**Subprocess fails with a missing-credential error.**
Phantom does not validate credentials at load time. The subprocess only sees the provider env vars when a query runs. If `api_key_env` names a variable that is not set in the process environment, the subprocess will fail at call time with the provider's own error message.
