# LLM gateway

Every AI call in Chainwright can go through one service, `services/llm-gateway`. It decides which provider and
model answers each kind of call, it is the only place that holds provider keys, and it replaces personal data
with placeholders before anything reaches a model ([ADR 0006](../adr/0006-llm-gateway.md),
[ADR 0021](../adr/0021-llm-gateway-service.md), [ADR 0022](../adr/0022-pii-redaction.md)). Budgets and an
audit log are being added next (build plan M3).

## Use it from the CLI

```bash
export CW_GATEWAY_TOKEN=...           # the token the gateway was started with
cw author flows/login.flow.yaml --gateway http://localhost:8090
```

No `ANTHROPIC_API_KEY` is needed on your machine. The gateway chooses the model, so `--provider`, `--model` and
`--base-url` cannot be used with `--gateway`. Saved steps name the model that answered.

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
| `CW_GATEWAY_CONFIG` | Optional file with routes and redaction settings (below). Without it every task goes to Claude, with all redaction on |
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

## HTTP API

| Method and path | Token | Answer |
|---|---|---|
| `GET /health` | no | `{ "status": "ok" }` |
| `POST /v1/complete` | yes | An `LlmRequest` in, an `LlmResponse` out (`packages/llm/src/types.ts`) |

A request names its `task`, a `system` prompt, `messages`, and optionally `json` (a JSON Schema for the answer),
`maxTokens` and `effort`. The response has `text`, `stop` (`end`, `max_tokens`, `refusal`), `provider`, `model`,
`usage` and `replay` (pass it back on the next assistant message to continue the conversation).

Errors are `{ "error": { "code", "message" } }`:

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | The body is not JSON or not a valid request; the message lists each problem |
| 401 | `unauthorized` | Missing or wrong gateway token |
| 413 | `too_large` | Body over 5 MB |
| 429 | `rate_limit` | The provider's rate limit; wait and retry |
| 502 | `no_credentials`, `auth`, `permission` | The gateway's provider key is missing or not accepted; fix it on the gateway |
| 502 | `not_found`, `bad_request`, `connection`, `provider` | The provider could not answer; the message says why |

## Logs

One line per call: task, provider, model, HTTP status, input and output tokens, time, and the error code if any.
For example `author claude claude-opus-5-5 200 in=5210 out=840 9120 ms`. Prompts and answers are never logged.

## Security

- Personal data is replaced before any provider call (see [Redaction](#redaction)); the placeholders are keyed
  with a secret derived from `CW_GATEWAY_TOKEN`, so changing the token changes every placeholder.
- Only the gateway receives provider keys. In Compose they are passed to the `llm-gateway` container only.
- All callers share one token for now; treat it like a password and rotate it by restarting the gateway with a
  new value. Per-caller identity comes with budgets (build plan 3.4).
- The port is bound to `127.0.0.1` in Compose. Put TLS in front of it before exposing it to other machines.
