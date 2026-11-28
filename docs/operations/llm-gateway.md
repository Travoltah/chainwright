# LLM gateway

Every AI call in Chainwright can go through one service, `services/llm-gateway`. It decides which provider and
model answers each kind of call, it is the only place that holds provider keys, and it replaces personal data
with placeholders before anything reaches a model. It also keeps token budgets per project, an audit log of
every call, and an optional cache of answers ([ADR 0006](../adr/0006-llm-gateway.md),
[ADR 0021](../adr/0021-llm-gateway-service.md), [ADR 0022](../adr/0022-pii-redaction.md),
[ADR 0023](../adr/0023-gateway-budgets-audit-cache.md)).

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
| `CW_GATEWAY_CONFIG` | Optional gateway file: routes, redaction, budgets, project tokens, audit and cache (below). Without it every task goes to Claude, with all redaction on and no budgets |
| `CW_GATEWAY_DATA_DIR` | Optional directory for budget usage (`usage.json`) and the audit log (`audit/`). Without it usage is kept in memory and there is no audit log. Compose sets `/data`, a volume |
| `ANTHROPIC_API_KEY` | Key for routes to Claude. The gateway warns at startup when a Claude route has none |
| `OPENAI_API_KEY` | Key for routes to OpenAI-compatible servers, when they need one |

## Routes

A route says which provider and model answers a task. Tasks: `author` (the AI Author), `heal` and `triage`
(coming with the healing and triage agents). A task without a route uses `default`; with no `default`, Claude
with `claude-opus-5-5`.

```yaml
routes:
  default: { provider: claude, model: claude-opus-5-5 }
  author: { provider: openai-compatible, baseUrl: "http://host.docker.internal:11434/v1", model: qwen3 }
```

| Field | Meaning |
|---|---|
| `provider` | `claude` or `openai-compatible` (OpenAI, vLLM, Ollama, LM Studio, ...) |
| `model` | Model id. Optional for Claude (default `claude-opus-5-5`); required for `openai-compatible` |
| `baseUrl` | API root of an OpenAI-compatible server, usually ending in `/v1`. Only for `openai-compatible` |

Keys never go in this file. In Docker Compose the file is `deploy/compose/llm-gateway.yaml`; restart the
gateway after changing it (`docker compose ... restart llm-gateway`).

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

## HTTP API

| Method and path | Token | Answer |
|---|---|---|
| `GET /health` | no | `{ "status": "ok" }` |
| `POST /v1/complete` | yes | An `LlmRequest` in, an `LlmResponse` out (`packages/llm/src/types.ts`) |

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
| 413 | `too_large` | Body over 5 MB |
| 429 | `rate_limit` | The provider's rate limit; wait and retry |
| 429 | `budget_reached` | The project has used its budget; the message says when it resets and how to raise it |
| 502 | `no_credentials`, `auth`, `permission` | The gateway's provider key is missing or not accepted; fix it on the gateway |
| 502 | `not_found`, `bad_request`, `connection`, `provider` | The provider could not answer; the message says why |

## Logs

One line per call: task, provider, model, HTTP status, input and output tokens, time, `cached`, the project,
redaction counts, the error code if any, and the request id. For example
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
