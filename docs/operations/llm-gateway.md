# LLM gateway

Every AI call in Chainwright can go through one service, `services/llm-gateway`. It decides which provider and
model answers each kind of call, and it is the only place that holds provider keys
([ADR 0006](../adr/0006-llm-gateway.md), [ADR 0021](../adr/0021-llm-gateway-service.md)). PII redaction,
budgets and an audit log are being added to it next (build plan M3).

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
| `CW_GATEWAY_CONFIG` | Optional routes file (below). Without it every task goes to Claude |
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

- Only the gateway receives provider keys. In Compose they are passed to the `llm-gateway` container only.
- All callers share one token for now; treat it like a password and rotate it by restarting the gateway with a
  new value. Per-caller identity comes with budgets (build plan 3.4).
- The port is bound to `127.0.0.1` in Compose. Put TLS in front of it before exposing it to other machines.
