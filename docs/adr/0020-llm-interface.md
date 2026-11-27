# 0020: One provider-neutral LLM interface in `packages/llm`

- Status: Accepted
- Date: 2026-11-27

## Context

[ADR 0006](0006-llm-gateway.md) puts every AI call behind one gateway that routes by task, redacts personal
data, enforces budgets and keeps an audit log, with pluggable providers. Until now the only AI caller, the
Author, called the Claude Messages API directly inside `ClaudeCompiler` ([ADR 0015](0015-ai-author.md)).
Healing and triage will need models too, and some customers need a self-hosted model.

Before the gateway exists (build plan slice 3.2) the callers need one interface that the gateway can later
sit behind, without each caller changing again.

## Decision

1. **`packages/llm` defines `LlmClient.complete(LlmRequest): LlmResponse`.** A request names its task
   (`author`, `heal`, `triage`), a system prompt, the messages, an optional JSON Schema for the answer, a token
   limit and an effort. A response has the text, why it stopped (`end`, `max_tokens`, `refusal`, with a
   category when the provider gives one), the provider and model that answered, token usage, and `replay`.
2. **Plain JSON in and out.** Requests and responses contain no SDK objects, so the gateway can carry them over
   HTTP unchanged. `replay` is opaque provider data (for Claude, the content blocks with thinking) that the
   caller passes back on the next assistant message, so a retry continues the conversation exactly. Providers
   that get no `replay` use the message text.
3. **Errors are `LlmError` with a code** (`no_credentials`, `auth`, `permission`, `not_found`, `rate_limit`,
   `bad_request`, `connection`, `provider`) and a plain message, so callers and the gateway can decide what to
   retry without knowing the provider.
4. **Two providers.**
   - `ClaudeProvider`: the Messages API exactly as the Author used it: structured output, the system prompt
     cached, adaptive thinking left to the model, server-side refusal fallback. Default model `claude-opus-5-5`.
   - `OpenAiCompatibleProvider`: the Chat Completions API over plain `fetch`, for OpenAI and for self-hosted
     servers (vLLM, Ollama, LM Studio). Strict `json_schema` response format; effort is not sent.
5. **Credentials come from the environment, never from settings**: `ANTHROPIC_API_KEY` (or an
   `ant auth login` profile) and `OPENAI_API_KEY`. `createLlmClient(settings)` builds a client from a provider
   name, a model and a base URL.
6. **The Author keeps its own seam.** `StepCompiler` stays; `LlmCompiler` implements it on any `LlmClient`.
   The prompt, output schema and validation are unchanged, and Claude requests are byte-for-byte what they were.

## Consequences

- `cw author` can use a self-hosted model now (`--provider openai-compatible --base-url ... --model ...`).
- The gateway (slice 3.2) becomes a third `LlmClient` that sends the same request over HTTP; callers do not
  change again.
- Features that only one provider has (prompt caching, refusal fallback, thinking replay) live inside that
  provider. The interface carries only what every caller needs.
- `@anthropic-ai/sdk` is now a dependency of `packages/llm` only.

## Alternatives considered

- **A multi-provider library (for example the Vercel AI SDK or LangChain):** another abstraction to follow,
  and it hides Claude features we rely on (refusal fallback, cached system prompt, thinking replay).
- **The OpenAI SDK for the OpenAI-compatible provider:** one request shape does not justify the dependency;
  self-hosted servers differ enough that a small, tested `fetch` call is easier to keep working.
- **Wait for the gateway and change callers once:** the gateway needs a request format to carry; defining it
  here lets 3.2 focus on routing and credentials.
