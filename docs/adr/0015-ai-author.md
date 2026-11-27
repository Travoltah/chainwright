# 0015: The AI Author compiles one step per request, validated and reviewed before use

- Status: Accepted
- Date: 2026-11-25

## Context

Non-coding testers write steps in plain English. Something has to turn those intents into the exact channel
details the deterministic engine runs ([ADR 0001](0001-ai-authors-deterministic-runs.md)). The output must
be correct enough to run, safe (no secrets, no invented values), reviewable, and cheap enough to use often.

## Decision

- **One structured request per step** to the Claude Messages API (default `claude-opus-5-5`, effort `high`,
  adaptive thinking by default). The answer is JSON with a fixed schema: `status` (`compiled` or
  `needs_info`), the step as YAML, questions, a note and a confidence. This is a workflow, not an open-ended
  agent: the code decides the order and the checks.
- **Grounding over guessing.** The request lists exactly which values exist (env names, data columns, context,
  what earlier steps save). Web steps can be grounded in the real page's accessibility snapshot (`--page`);
  API steps in an API definition (`--spec`). Without grounding, the model must lower its confidence.
- **Validate like hand-written steps.** Each proposal is merged into the flow and checked with `parseFlow`.
  On errors, the errors go back in the same conversation for one correction. Steps that still fail are
  reported, never written.
- **Ask, don't guess.** Ambiguous intents come back as questions.
- **The tester's words win.** `id`, `channel`, `name` and `intent` cannot be changed; existing `extract` and
  `assert` entries are kept.
- **Review by default.** `cw author` shows a proposal; `--write` saves it, with a comment naming the model,
  date and confidence above each compiled step.
- **Safety:** secret values are never sent (only names); page and API content is wrapped in tags the model is
  told to treat as data, not instructions; server-side refusal fallback is enabled.
- **Provider seam.** `StepCompiler` is an interface; `ClaudeCompiler` is the first implementation (since
  [ADR 0020](0020-llm-interface.md), `LlmCompiler` on any `LlmClient` from `packages/llm`). The LLM
  gateway ([ADR 0006](0006-llm-gateway.md)) will sit behind the same interface.

## Consequences

- Compiled steps are as trustworthy as hand-written ones syntactically and referentially; whether the element
  names match the page is only as good as the grounding, which is why confidence and review are surfaced.
- Tests never call the API: the scripted compiler covers the logic, and a fake client checks the request shape.
- Multi-page web flows are grounded only on the page passed with `--page`. A later "explorer" can replay
  earlier steps to snapshot each page.

## Alternatives considered

- **A free-running agent with browser tools:** better grounding across pages, but harder to control, test and
  cost-bound; revisit for the explorer.
- **Writing without review:** faster, but contradicts the principle that every AI change is reviewable.
- **Free-form text output parsed with regexes:** brittle; structured output gives a guaranteed shape.
