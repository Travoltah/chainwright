# LLM gateway

Every AI call in Chainwright can go through one service, `services/llm-gateway`. It decides which provider and
model answers each kind of call, it is the only place that holds provider keys, and it replaces personal data
with placeholders before anything reaches a model. It also keeps token budgets per project, an audit log of
every call, and an optional cache of answers. Its [dashboard](#dashboard) lets you choose the model for each
kind of call and shows tokens used, tokens remaining and cost ([ADR 0006](../adr/0006-llm-gateway.md),
[ADR 0021](../adr/0021-llm-gateway-service.md), [ADR 0022](../adr/0022-pii-redaction.md),
[ADR 0023](../adr/0023-gateway-budgets-audit-cache.md), [ADR 0024](../adr/0024-model-catalogue-and-usage-dashboard.md)).

## Use it from the CLI

```bash
export CW_GATEWAY_TOKEN=...           # the token the gateway was started with
cw author flows/login.flow.yaml --gateway http://localhost:8090 --project payments
```

No `ANTHROPIC_API_KEY` is needed on your machine. The gateway chooses the model, so `--provider`, `--model` and
`--base-url` cannot be used with `--gateway`. Saved steps name the model that answered. `--project` names the
project the calls count against (see [Projects and budgets](#projects-and-budgets)).

## Run it

Docker Compose starts it as `llm-gateway` on `127.0.0.1:8090` (see [Docker Compose](docker-compose.md)). On its
own:

```bash
npm run build
CW_GATEWAY_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=sk-ant-... node services/llm-gateway/dist/main.js
```

It prints its routes when it starts, and stops with a list of problems if a setting or route cannot work.

| Setting | Meaning |
|---|---|
| `CW_GATEWAY_TOKEN` | Required. At least 24 random characters. Callers send it as `Authorization: Bearer <token>` |
| `CW_GATEWAY_PORT` | Default `8090` |
| `CW_GATEWAY_HOST` | Address to listen on. Default `127.0.0.1`; the container image uses `0.0.0.0` |
| `CW_GATEWAY_CONFIG` | Optional gateway file: routes, embeddings, redaction, budgets, project tokens, audit and cache (below). Without it every task goes to Claude, with all redaction on and no budgets |
| `CW_GATEWAY_DATA_DIR` | Optional directory for budget usage (`usage.json`) and the audit log (`audit/`). Without it usage is kept in memory and there is no audit log. Compose sets `/data`, a volume |
| `ANTHROPIC_API_KEY` | Key for routes to Claude. The gateway warns at startup when a Claude route has none |
| `OPENAI_API_KEY` | Key for OpenAI-compatible models that do not name another variable |
| `NVIDIA_API_KEY` | Free key from [build.nvidia.com](https://build.nvidia.com) for the NVIDIA models |
| `GEMINI_API_KEY` | Key from [Google AI Studio](https://aistudio.google.com) for the Gemini models (free tier) |
| `GROQ_API_KEY` | Key from [console.groq.com](https://console.groq.com) for the Groq models (free tier) |
| `OPENROUTER_API_KEY` | Key from [openrouter.ai](https://openrouter.ai) for the OpenRouter models, free and paid |
| `XAI_API_KEY` | Key from [console.x.ai](https://console.x.ai) for Grok (paid only) |

## Models and routes

A route says which model answers a task. Tasks: `author` (the AI Author), `heal` (healing's embeddings, through
`embed:`) and `triage` (the Triage agent, which classifies failed tests the rules leave open; a small, fast model is
enough). The API calls `triage` when it has `CW_GATEWAY_URL`, at most ten times per run. A task without a route uses `default`; with no `default`, `claude-opus-5-5`.
Choose routes on the [dashboard](#dashboard), or in the gateway file:

```yaml
routes:
  default: claude-opus-5-5
  author: nvidia-nemotron-3.5-super
```

Built-in models ([ADR 0025](../adr/0025-free-and-low-cost-models.md); prices in US dollars per million input /
output tokens for the tier described, as listed in November 2026; free tiers cost 0). Set the key for a group and
its models become ready on the dashboard; the startup log says how many are ready.

| Group and key | Name | Model | Price in / out |
|---|---|---|---|
| Anthropic, `ANTHROPIC_API_KEY` | `claude-opus-5-5` | Claude Opus 5.5 | $4 / $20 |
| | `claude-sonnet-5-5` | Claude Sonnet 5.5 | $2 / $10 |
| | `claude-haiku-5-5` | Claude Haiku 5.5 | $0.10 / $0.50 |
| NVIDIA, `NVIDIA_API_KEY` | `nvidia-nemotron-3.5-super` | `nvidia/nemotron-3.5-super-vl-120b-a12b` | free |
| | `nvidia-nemotron-3-ultra` | `nvidia/nemotron-3-ultra-550b-a55b` | free |
| | `nvidia-nemotron-3.5-lightning` | `nvidia/nemotron-3.5-lightning-30b-a3b` | free |
| | `nvidia-mistral-large-4` | `mistralai/mistral-large-4-1t-a52b` | free |
| | `nvidia-kimi-k3.1-pro` | `moonshotai/kimi-k3.1-pro` (slow: minutes per answer) | free |
| Google Gemini, `GEMINI_API_KEY` | `gemini-3.8-flash` | `gemini-3.8-flash` | free tier ($0.825 / $4.125 with billing) |
| | `gemini-3.5-flash-lite` | `gemini-3.5-flash-lite` | free tier ($0.30 / $2.50 with billing) |
| | `gemini-3.1-flash-lite` | `gemini-3.1-flash-lite` | free tier ($0.25 / $1.50 with billing) |
| Groq, `GROQ_API_KEY` | `groq-gpt-oss-120b` | `openai/gpt-oss-120b` | free tier |
| | `groq-gpt-oss-20b` | `openai/gpt-oss-20b` | free tier |
| OpenRouter, `OPENROUTER_API_KEY` | `openrouter-nemotron-3.5-super-free` | `nvidia/nemotron-3.5-super-vl:free` | free |
| | `openrouter-nemotron-3-ultra-free` | `nvidia/nemotron-3-ultra-550b-a55b:free` | free |
| | `openrouter-gemma-4-31b-free` | `google/gemma-4-31b-it:free` | free |
| | `openrouter-ernie-5.5-flash-free` | `baidu/ernie-5.5-flash-preview:free` | free |
| | `openrouter-deepseek-v4.1-flash` | `deepseek/deepseek-v4.1-flash` | $0.051 / $0.567 |
| | `openrouter-deepseek-v4-pro` | `deepseek/deepseek-v4-pro` | $0.89 / $1.507 |
| | `openrouter-qwen3.8-flash` | `qwen/qwen3.8-flash` | $0.15 / $0.47 |
| | `openrouter-qwen3.7-plus` | `qwen/qwen3.7-plus` | $0.32 / $1.28 |
| | `openrouter-glm-5.3` | `z-ai/glm-5.3` | $0.07 / $1.40 |
| | `openrouter-glm-5.3-flash` | `z-ai/glm-5.3-flash` | $0.15 / $0.50 |
| | `openrouter-gpt-5-nano` | `openai/gpt-5-nano` | $0.05 / $0.40 |
| | `openrouter-gpt-5.6-luna` | `openai/gpt-5.6-luna` | $0.20 / $1.20 |
| | `openrouter-mistral-small` | `mistralai/mistral-small-2603` | $0.15 / $0.60 |
| | `openrouter-mistral-large-4` | `mistralai/mistral-large-4-0` | $0.70 / $2.10 |
| | `openrouter-gemini-3.8-flash` | `google/gemini-3.8-flash` | $0.825 / $4.125 |
| | `openrouter-grok-4.3` | `x-ai/grok-4.3` | $1.25 / $2.50 |
| | `openrouter-llama-4-scout` | `meta-llama/llama-4-scout` | $0.10 / $0.30 |
| xAI, `XAI_API_KEY` | `xai-grok-4.3` | `grok-4.3` | $1.25 / $2.50 |
| | `xai-grok-4.7` | `grok-4.7` | $2 / $6 |

Free tiers have small quotas: NVIDIA about 40 requests a minute; Gemini about 20 requests a day on Flash (more on
Flash-Lite); Groq about 30 a minute and 1,000 a day; OpenRouter `:free` models 20 a minute and 50 a day (1,000 a
day after buying $10 of credit). **Google uses Gemini free-tier prompts to improve its products, and OpenRouter's
free providers may train on prompts.** Redaction still removes personal data first, but do not send anything else
you would not share. xAI has no free tier. The dashboard shows these notes beside each model.

Add models, or replace a built-in one (for example when a price changes), under `models:`:

```yaml
models:
  local-qwen:
    provider: openai-compatible
    baseUrl: "http://host.docker.internal:11434/v1"
    model: qwen3
    label: Qwen 3 on our GPU box
    price: { input: 0, output: 0 }
  claude-opus-5-5: { provider: claude, model: claude-opus-5-5, label: Claude Opus 5.5, price: { input: 4, output: 20 } }
routes:
  author: local-qwen
```

| Field | Meaning |
|---|---|
| `provider` | `claude` or `openai-compatible` (OpenAI, NVIDIA, vLLM, Ollama, LM Studio, ...) |
| `model` | Model id. Optional for Claude (default `claude-opus-5-5`); required for `openai-compatible` |
| `baseUrl` | API root of an OpenAI-compatible server, usually ending in `/v1`. Only for `openai-compatible` |
| `apiKeyEnv` | The environment variable holding the key, set on the gateway (default `OPENAI_API_KEY`). Never the key itself |
| `jsonMode` | `schema` (default: a strict JSON Schema, falling back to `object` if the server rejects it) or `object` (any JSON object, schema in the prompt) |
| `label` | Name shown on the dashboard |
| `group` | Heading it is listed under on the dashboard (default: the replaced built-in model's group, or "From the gateway file") |
| `note` | Shown beside it on the dashboard: limits, data use, speed (up to 400 characters) |
| `price` | `input` and `output`, US dollars per million tokens. Without it, usage shows tokens but no cost |

A route can also describe a model inline (`author: { provider: openai-compatible, baseUrl: ..., model: qwen3 }`).
Keys never go in this file. In Docker Compose the file is `deploy/compose/llm-gateway.yaml`; restart the gateway
after changing it (`docker compose ... restart llm-gateway`). Choices made on the dashboard win over the file.

### The free NVIDIA model

1. Create a free account at [build.nvidia.com](https://build.nvidia.com) and get an API key (it starts with
   `nvapi-`).
2. Put it in `deploy/compose/.env` as `NVIDIA_API_KEY=nvapi-...` (or the gateway's environment), and restart the
   gateway. The key belongs in `.env`, which git ignores, never in `.env.example`.
3. Choose **Nemotron 3.5 Super on NVIDIA** on the dashboard, or set `routes: { default: nvidia-nemotron-3.5-super }`.

The free tier is rate-limited (about 40 requests a minute) and is meant for trying things out, not production.
Personal data is still redacted before anything is sent. Nemotron 3.5 Super is a reasoning model: its thinking
counts as output tokens, so a call uses more tokens than the answer suggests. Expect more Author steps to need a
retry than with Claude Opus; every answer is validated, so the cost is steps to retry, not broken files.

NVIDIA retires hosted models from time to time (`openai/gpt-oss-120b`, the earlier built-in model, went on
3 September 2026). A retired model's calls fail with "... no longer offers model ...". Choose another model on the
dashboard, or add the replacement under `models:`; the models a key can use are listed by
`GET https://integrate.api.nvidia.com/v1/models`.

## Redaction

Before a request goes to any provider, the gateway replaces personal data in the system prompt and every
message with placeholders such as `[PHONE_3fa91c]`. It puts the values back into the answer the caller reads,
so a step the Author writes still contains the real email address. The provider never sees them.

| Kind | Found |
|---|---|
| `email` | Email addresses |
| `phone` | Phone numbers (MSISDN): after a label (`msisdn:`, `phone`, `mobile`), `+` or `00` international numbers, numbers starting with a common country code (`2547...`), national numbers starting with `0` |
| `national_id` | After a label (`National ID:`, `id_number`, `passport no`, `NIN`, `SSN`); South African ID numbers; US SSNs; UK National Insurance numbers |
| `account` | IBANs (checked), values after an account label (`account no:`, `accountNumber`, `a/c`) |
| `card` | Payment card numbers (Luhn-checked) |
| `name` | After a title (`Mr`, `Mrs`, `Dr`, ...), after "my name is", after a role word (`customer`, `beneficiary`, `payee`, ...), and person-name fields (`firstName`, `last_name`, `holderName`, ...), in any alphabet |

The same value always gets the same placeholder (a keyed hash; the key comes from `CW_GATEWAY_TOKEN`), so
retries and prompt caching keep working. Values are never logged; the call log counts them
(`redacted=phone:2,name:1`).

Not caught: names written without a title, label or role word ("ask Peter"), postal addresses and dates of birth.
Calls that do not go through the gateway are not redacted.

Settings, in the same file as the routes:

```yaml
redaction:
  disable: [name]                   # kinds to leave alone
  allow: ["254700000001"]           # exact values never replaced, e.g. published test numbers
  # enabled: false                  # turns redaction off entirely (the gateway says so when it starts)
```

## Projects and budgets

Every call is for a project. Callers using the shared `CW_GATEWAY_TOKEN` name it in the
`X-Chainwright-Project` header (`cw author --project payments`). A call that names no project is counted as `-`.

A budget is a number of AI tokens (input plus output) per UTC day or month:

```yaml
budget:
  default: { tokens: 2000000, per: month }       # each project without its own budget, counted separately
  projects:
    payments: { tokens: 5000000, per: month }
    mobile: { tokens: 200000, per: day }
```

Once a project has used its budget for the period, its calls are refused until the period resets:

```text
Budget reached: Project payments has used 5,000,140 of 5,000,000 AI tokens this month (November 2026).
It resets on 1 December 2026. To raise the limit, change budget.projects.payments.tokens in
/etc/chainwright/llm-gateway.yaml on the LLM gateway and restart it.
```

The answer is HTTP 429 with code `budget_reached` and a `Retry-After` header. The call that crosses the limit
finishes, so a project can end a period slightly over. Answers from the cache cost nothing. Usage is kept in
`usage.json` in `CW_GATEWAY_DATA_DIR`, so a restart does not reset it; to reset a project early, stop the
gateway and remove its entries from that file.

### Project tokens

The shared token can name any project, so it belongs to Chainwright's own services and operators. To stop
teams spending each other's budget, give a project its own token. The file names an environment variable,
never the value:

```yaml
projectTokens:
  payments: CW_GATEWAY_TOKEN_PAYMENTS     # at least 24 random characters, set on the gateway
```

A call with a project token counts against that project without a header. Naming another project is refused
(403 `wrong_project`).

## Audit log

With `CW_GATEWAY_DATA_DIR` set, the gateway writes one JSON line per call to
`audit/<UTC date>.jsonl`: time, request id, project, task, provider, model, status, tokens, time taken, whether
the cache answered, the error code, how many values were redacted, and the request and reply exactly as the
provider saw them. Personal data appears only as placeholders, and `replay` data is left out. Refusals and
cache hits are recorded too. The `X-Request-Id` response header matches the `id` in the record.

```yaml
audit:
  content: false        # keep who, what, when and how much, without prompts and replies
  keepDays: 90          # delete files older than this; default 30
  # enabled: false      # no audit log, even with a data directory
```

The files hold your prompts (redacted), so treat the directory like the database: restrict access and back it
up as your retention policy requires.

## Cache

Off by default. When on, an identical request (same project, route and redacted content) within the time limit
gets the stored answer without a provider call or budget use. Only complete answers are kept, in memory.

```yaml
cache:
  enabled: true
  ttlSeconds: 3600      # default
  maxEntries: 500       # default; least recently used out first
```

Send `Cache-Control: no-cache` to ask the provider again. Responses carry `X-Cw-Cache: hit` or `miss`. It is
off by default because asking again after a poor answer would return the same answer.

## Embeddings

Self-healing ([ADR 0048](../adr/0048-self-healing-and-triage.md)) can compare a missing element with the page's
elements by meaning as well as by rules, using an embedding model: it turns short texts into vectors, and similar
texts get similar vectors. Claude has no embedding model, so this uses any server that speaks the OpenAI Embeddings
API (`POST /embeddings`): OpenAI, Ollama, vLLM, LM Studio and others. Without an `embed:` section, embeddings are off
and healing uses rules only.

```yaml
embed:
  baseUrl: http://host.docker.internal:11434/v1   # Ollama on the Docker host; https://api.openai.com/v1 for OpenAI
  model: nomic-embed-text                         # or text-embedding-3-small on OpenAI
  apiKeyEnv: OPENAI_API_KEY                       # only if the server needs a key; never the key itself
  label: Nomic embed (local)                      # optional, for the startup log
  price: { input: 0.02 }                          # optional: US dollars per million tokens
```

`POST /v1/embed` takes `{ "task": "heal", "inputs": ["button \"Log in\"", ...] }` (1 to 64 texts of up to 2,000
characters) and answers `{ vectors, provider, model, usage: { inputTokens } }`, one vector per text in order.
Embed calls use the same tokens and project header as completions. Personal data is redacted first, and the call
counts against the project's budget. It shows on the dashboard under the embedding model's name, and is audited
with the task `heal:embed`. Embed calls are never cached. A self-hosted model keeps page text on your own machines.

Healing sends the accessible names of up to 20 elements per heal (and, once per element, the name the element had
when its step last passed). The API and the orchestrator call the gateway when they have `CW_GATEWAY_URL` and
`CW_GATEWAY_TOKEN`, naming the run's project, and give up after 8 seconds. See
[the web guide](../guides/web.md#when-the-page-changes-self-healing).

## Dashboard

Open `http://localhost:8090/dashboard` (Compose) and enter the shared `CW_GATEWAY_TOKEN`. The token stays in that
browser tab only.

- **AI model:** choose the model for the default route, the Author, the healing agent and the triage agent. A
  change applies to the next call and is saved in `routes.json` in `CW_GATEWAY_DATA_DIR`. Models whose key is not
  set on the gateway are marked.
- **Usage:** for today, this month or the last 30 days (UTC): tokens used (in and out), tokens remaining in each
  project's current budget period, cost in US dollars, calls (from cache, failed or refused), tokens per day, and
  tables by project (with a budget bar) and by model.

Usage is recorded per day, project and model in `ledger.json` in `CW_GATEWAY_DATA_DIR` (kept 400 days). Cost is
worked out when each call is made, from the model's price at that time. Models without a price count tokens but
add no cost, and the dashboard then says the cost is a minimum.

The page needs the shared token; project tokens cannot open it. It is for operators: keep the gateway port on a
trusted network until per-user sign-in arrives with the web studio.

## HTTP API

| Method and path | Token | Answer |
|---|---|---|
| `GET /health` | no | `{ "status": "ok" }` |
| `POST /v1/complete` | yes | An `LlmRequest` in, an `LlmResponse` out (`packages/llm/src/types.ts`) |
| `POST /v1/embed` | yes | An `EmbedRequest` (`task`, `inputs`) in, an `EmbedResponse` (`vectors`, `provider`, `model`, `usage`) out; see [Embeddings](#embeddings) |
| `GET /dashboard` | no (the page asks for it) | The dashboard page |
| `GET /v1/admin/models` | shared | `{ models: [{ name, label, provider, model, price, keyEnv, available }], routes }` |
| `PUT /v1/admin/routes/<route>` | shared | `{ "model": "<name>" }`, or `{ "model": null }` to follow the default; answers `{ routes }` |
| `GET /v1/admin/usage?view=today\|month\|30d` | shared | `{ totals: { tokens, inputTokens, outputTokens, cost, calls, remaining, budgeted }, projects, models, days }` |

Request headers: `Authorization: Bearer <token>` (shared or project token), `X-Chainwright-Project: <slug>`
(optional), `Cache-Control: no-cache` (optional). Response headers: `X-Request-Id`, and `X-Cw-Cache` when the
cache is on.

A request names its `task`, a `system` prompt, `messages`, and optionally `json` (a JSON Schema for the answer),
`maxTokens` and `effort`. The response has `text`, `stop` (`end`, `max_tokens`, `refusal`), `provider`, `model`,
`usage` and `replay` (pass it back on the next assistant message to continue the conversation).

Errors are `{ "error": { "code", "message" } }`:

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | The body is not JSON or not a valid request; the message lists each problem |
| 400 | `invalid_request` | `X-Chainwright-Project` is not a project slug |
| 401 | `unauthorized` | Missing or wrong gateway token |
| 403 | `wrong_project` | A project token was used for another project |
| 403 | `admin_only` | A project token was used on a dashboard endpoint |
| 404 | `embed_not_configured` | `POST /v1/embed` on a gateway without an `embed:` section |
| 413 | `too_large` | Body over 5 MB |
| 429 | `rate_limit` | The provider's rate limit; wait and retry |
| 429 | `budget_reached` | The project has used its budget; the message says when it resets and how to raise it |
| 502 | `no_credentials`, `auth`, `permission` | The gateway's provider key is missing or not accepted; fix it on the gateway |
| 502 | `not_found`, `bad_request`, `connection`, `provider` | The provider could not answer; the message says why |

## Logs

One line per call: task, provider, model, HTTP status, input and output tokens, time, `cached`, the project,
redaction counts, the error code if any, and the request id. The audit log also records the model's catalogue
name and the cost. For example
`author claude claude-opus-5-5 200 in=5210 out=840 9120 ms project=payments redacted=phone:1 id=4f0c...`.
Prompts and answers are never written to the console; they go only to the audit log, redacted.

## Security

- Personal data is replaced before any provider call (see [Redaction](#redaction)); the placeholders are keyed
  with a secret derived from `CW_GATEWAY_TOKEN`, so changing the token changes every placeholder.
- Only the gateway receives provider keys. In Compose they are passed to the `llm-gateway` container only.
- The shared token can act for any project; keep it to Chainwright's services and operators, and give teams
  project tokens. Rotate tokens by restarting the gateway with new values.
- The audit log holds redacted prompts and replies; restrict access to the data directory.
- The port is bound to `127.0.0.1` in Compose. Put TLS in front of it before exposing it to other machines.
