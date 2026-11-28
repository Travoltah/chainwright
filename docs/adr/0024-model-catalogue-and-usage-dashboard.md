# 0024: Model catalogue, model choice and usage dashboard in the LLM gateway

- Status: Accepted
- Date: 2026-11-28
- Amended 2026-11-28: NVIDIA retired `openai/gpt-oss-120b` on 2026-09-03. The built-in NVIDIA model is now
  `nvidia-nemotron-3.5-super` (`nvidia/nemotron-3.5-super-vl-120b-a12b`), which enforces strict JSON Schemas, so it
  uses the default `jsonMode`. The text below keeps the original decision.

## Context

Teams want to choose which AI model answers each kind of call without editing YAML and restarting, and to see
how many tokens they have used, how many their budgets leave, and what it costs. The web studio (M4) is not
built yet. Until a Claude key is in place, the team wants to use NVIDIA's free hosted `gpt-oss-120b`, which
speaks the OpenAI Chat Completions API at `https://integrate.api.nvidia.com/v1` with an `nvapi-` key.

## Decision

1. **A model catalogue.** The gateway knows built-in models (Claude Opus 5.5, Sonnet 5.5 and Haiku 5.5 with
   their published prices, and `nvidia-gpt-oss-120b` with price 0 and key variable `NVIDIA_API_KEY`), plus any
   under `models:` in the gateway file, which can add models or replace a built-in one (for example a new price).
   A model has `provider`, `model`, `baseUrl`, `apiKeyEnv` (the variable holding its key; never the key),
   `jsonMode`, `label` and `price` (US dollars per million input and output tokens).
2. **Routes name a model.** `routes: { author: nvidia-gpt-oss-120b }`; an inline model (the earlier form) still
   works. The default route uses `claude-opus-5-5` unless set.
3. **Choosing on the dashboard.** `PUT /v1/admin/routes/<route>` changes a route while the gateway runs. The
   choice is saved in `<CW_GATEWAY_DATA_DIR>/routes.json` and wins over the file at startup; a saved choice for a
   model that no longer exists is skipped with a warning.
4. **A usage ledger.** After every call the gateway adds calls, cache hits, failures, input and output tokens and
   cost to a row per UTC day, project and model in `<data dir>/ledger.json` (memory without a data directory;
   400 days kept). Cost is computed at call time from the model's price, so a later price change does not
   rewrite history. Cache hits cost 0. Models without a price add tokens but no cost, and the report says the
   cost is then a minimum.
5. **The dashboard** is one page served by the gateway at `/dashboard`, with no external files and a strict
   Content-Security-Policy (nonce scripts and styles, `connect-src 'self'`). It asks for the shared gateway
   token, keeps it in the browser tab's session storage, and calls `GET /v1/admin/models`,
   `PUT /v1/admin/routes/<route>` and `GET /v1/admin/usage?view=today|month|30d`. These need the shared token;
   project tokens get 403. The usage report gives tokens used, tokens remaining in each project's current
   budget period, cost, calls, and breakdowns by project, by model and by day. The studio will call the same
   endpoints.
6. **OpenAI-compatible servers that reject strict JSON Schemas.** The provider falls back once from a strict
   `json_schema` response format to `json_object` with the schema in the system prompt, and keeps using that.
   `jsonMode: object` skips the first try; the NVIDIA entry sets it, because reports differ on whether hosted
   gpt-oss enforces schemas. The Author validates every answer either way. A trailing end-of-turn marker such as
   `<|return|>`, which some gpt-oss hosts leave in the text, is removed. `cw author --api-key-env NVIDIA_API_KEY`
   lets direct calls use such a server.

## Consequences

- An operator can move the Author to the free NVIDIA model, or back to Claude, in one click, and see spend.
- Built-in prices will go stale; they are overridable in the file, and the docs say where they came from.
- The dashboard is for operators holding the shared token. Per-user sign-in and roles come with the studio
  (4.1); until then the page should not be exposed beyond the operators' network.
- The free NVIDIA tier is rate-limited (about 40 requests a minute, by community reports) and is not meant for
  production or sensitive data. Redaction still applies before any call.

## Alternatives considered

- **Wait for the studio:** the team needs model choice and spend now; the endpoints are reusable.
- **A separate dashboard service:** another container and another login for one page.
- **Cost from the audit log:** the audit log can be off or content-free; a small ledger is cheaper to query.
- **Money budgets:** budgets stay in tokens (ADR 0023); cost is shown alongside.
