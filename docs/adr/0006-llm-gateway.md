# 0006: One LLM gateway with redaction and pluggable providers

- Status: Accepted
- Date: 2026-11-22

## Context

Agents call LLMs. Regulated customers (banks, telcos) require that personal data does not leave their
control, some need self-hosted models, and costs must be capped per project.

## Decision

All LLM calls go through one gateway service that routes by task to a configured provider and model,
redacts PII before sending, enforces per-project token budgets, caches results, and logs prompts and
outputs for audit. Providers are pluggable: Claude, OpenAI-compatible APIs and self-hosted models.

## Consequences

- One place to enforce data protection and cost control.
- Agents never hold provider credentials.
- The gateway is on the critical path for authoring and healing (not for green runs; see [0001](0001-ai-authors-deterministic-runs.md)).

## Alternatives considered

- **Each agent calls providers directly:** duplicated controls and leaked credentials.
