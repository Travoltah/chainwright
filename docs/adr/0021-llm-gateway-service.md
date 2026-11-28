# 0021: The LLM gateway as a small HTTP service that routes by task

- Status: Accepted
- Date: 2026-11-27

## Context

[ADR 0006](0006-llm-gateway.md) decided that every AI call goes through one gateway, and
[ADR 0020](0020-llm-interface.md) gave callers a plain-JSON `LlmClient` interface for it to carry. This slice
builds the service: routing by task and keeping provider credentials away from callers. PII redaction (3.3),
budgets and the audit log (3.4) are added to it next.

## Decision

1. **One endpoint, the interface over HTTP.** `POST /v1/complete` takes an `LlmRequest` and returns an
   `LlmResponse`, both exactly as `packages/llm` defines them. `GET /health` answers without a token. Errors are
   `{ "error": { "code", "message" } }`; provider errors keep their `LlmError` code (rate limits as HTTP 429,
   other provider problems as 502), so `GatewayClient` rebuilds the same error the caller would have had
   calling the provider directly.
2. **Routing by task from a YAML file.** `CW_GATEWAY_CONFIG` names a file with `routes.default`,
   `routes.author`, `routes.heal` and `routes.triage`, each a provider, model and (for OpenAI-compatible
   servers) base URL. A task without a route uses `default`; without a file, everything goes to Claude. Every
   route is built when the gateway starts, so a route that cannot work stops it with a message naming the route.
   The same file will hold redaction and budget settings.
3. **The gateway chooses the model.** Callers name the task, not the provider or model; `cw author --gateway`
   refuses `--provider`, `--model` and `--base-url`. The response names the model that answered.
4. **Credentials only on the gateway.** `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are given to the gateway
   container only, never written in the routes file. Callers hold one shared bearer token,
   `CW_GATEWAY_TOKEN` (at least 24 characters, compared in constant time). Credential errors say they are fixed
   on the gateway, not on the caller's machine.
5. **Plain Node `http`, no framework.** One route and no per-user state does not justify NestJS; the request is
   checked with zod, as in the API. Bodies are limited to 5 MB.
6. **Logs without content.** One line per call: task, provider, model, HTTP status, tokens and time. Prompts
   and answers are never logged; the audit log (3.4) will decide what is kept, where, and for how long.

## Consequences

- `cw author --gateway http://localhost:8090` works with only `CW_GATEWAY_TOKEN`; testers no longer need a
  provider key.
- The API and agents will call the gateway with the same `GatewayClient` when they start using models.
- One shared token means the gateway cannot yet tell callers apart. Per-project budgets (3.4) will need the
  caller's project; that slice will add it to the request or move to per-caller tokens. (Resolved in
  [ADR 0023](0023-gateway-budgets-audit-cache.md): a project header, plus optional project tokens.)
- Docker Compose starts the gateway by default; `.env` gains `CW_GATEWAY_TOKEN`.

## Alternatives considered

- **Use an existing proxy (LiteLLM, an API gateway):** a Python service to run and patch for redaction and
  budgets in our own terms, and it speaks the OpenAI format, which loses Claude features the Author relies on.
- **API tokens from the control plane:** ties the gateway to the API's database before it needs it; the
  shared token can be replaced when budgets need per-caller identity.
- **Model chosen by the caller:** makes moving a task to a self-hosted model a change in every caller.
