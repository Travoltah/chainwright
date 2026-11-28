# 0023: Project budgets, audit log and response cache in the LLM gateway

- Status: Accepted
- Date: 2026-11-27

## Context

[ADR 0006](0006-llm-gateway.md) gives the LLM gateway per-project token budgets and an audit trail. Budgets need
to know which project a call is for, which [ADR 0021](0021-llm-gateway-service.md) left open: every caller
shared one token. Teams also re-run the Author on the same steps, so identical requests are common.

## Decision

1. **Callers name their project.** A call carries `X-Chainwright-Project: <slug>`. The shared `CW_GATEWAY_TOKEN`
   may name any project; it belongs to trusted Chainwright services (the API, the agents) and to operators.
   The gateway file can also give a project its own token (`projectTokens: { payments: CW_GATEWAY_TOKEN_PAYMENTS }`,
   naming an environment variable, never the value). A call with a project token counts against that project
   only, and naming another project is refused (403 `wrong_project`). A call that names no project is counted
   as `-`. `cw author --gateway <url> --project <slug>` sends the header.
2. **Budgets are tokens per UTC day or month**, input plus output, set in the gateway file under
   `budget.default` (each project without its own, counted separately) and `budget.projects.<slug>`. Before
   calling a provider the gateway checks the project's usage for the current period; once it has reached the
   budget, the call is refused with HTTP 429, code `budget_reached`, a `Retry-After` until the period resets,
   and a message that says who is over, by how much, when it resets, and which setting in which file raises
   the limit. The call that crosses the limit is allowed to finish, so a project can end slightly over.
3. **Usage is kept in `<CW_GATEWAY_DATA_DIR>/usage.json`**, written through a temporary file after each call, so
   budgets survive a restart. Without a data directory it is kept in memory, and the gateway says so at
   startup. One gateway process per data directory.
4. **The audit log** is one JSON line per call in `<CW_GATEWAY_DATA_DIR>/audit/<UTC date>.jsonl`: time, request
   id, project, task, provider, model, status, tokens, time taken, cache hit, error code, redaction counts, and
   (unless `audit.content: false`) the request and the reply exactly as the provider saw them, which means
   after redaction ([ADR 0022](0022-pii-redaction.md)). `replay` data is left out. Refusals and cache hits are
   recorded too. Files older than `audit.keepDays` (default 30) are deleted at startup and daily. The record is
   written before the caller gets the answer; a write failure is reported on the console and does not fail
   the call. The `X-Request-Id` response header matches the record and the console line.
5. **The response cache is off unless `cache.enabled: true`.** It is in memory, keyed on project, route and the
   whole redacted request, with a time limit (`ttlSeconds`, default 3600) and a size limit (`maxEntries`,
   default 500, least recently used out first). Only complete answers (stop `end`) are kept. A hit costs no
   tokens and is served even when the project is over budget. `Cache-Control: no-cache` asks the provider
   again. Responses carry `X-Cw-Cache: hit` or `miss`.

## Consequences

- An operator can cap AI spend per project and see every prompt and reply after the fact, without personal
  data in either the log or the cache.
- A refusal tells the caller exactly what to change; it does not need gateway access to understand it.
- A project header sent with the shared token is trusted. Projects that must not spend each other's budget get
  their own tokens.
- Budgets count tokens, not money: input, output and cached input count the same. Prices differ by model and
  change, and tokens are what callers can see in each response.
- Usage and the audit log are files, so one gateway instance owns a data directory. Several instances would
  need a shared store; that can replace the file store behind the same interface.
- The cache is off by default because asking again after a poor answer ("try again") would get the same answer.

## Alternatives considered

- **Budgets in money:** closer to what finance asks for, but needs a price list per model kept up to date; can
  be layered on top of token counts later.
- **Only per-project tokens, no header:** strongest separation, but every Chainwright service would need a token
  per project. The header with the shared token keeps internal callers simple.
- **Usage and audit in PostgreSQL:** survives several instances, but makes the gateway depend on the database
  and its migrations. The gateway stays standalone for now.
- **Cache on by default:** saves tokens on reruns, but makes retries after a poor answer useless.
