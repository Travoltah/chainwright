# 0001: AI writes and repairs tests; a deterministic engine runs them

- Status: Accepted
- Date: 2026-11-22

## Context

The platform is "agentic": AI agents author tests from requirements, repair them when the application
changes, and explain failures. One option is to have an LLM drive every click and request at run time.
That makes every run slow, costly and non-deterministic, and hard to audit ("why did this pass?").

## Decision

AI is used to **author** (turn requirements and plain-English intents into concrete steps) and to
**repair** and **triage** (only when a step fails). Runs execute the compiled steps with a
deterministic engine that makes no AI calls. Compiled intents are cached per application version.

## Consequences

- A green run makes zero LLM calls: fast, cheap and repeatable.
- Every AI change is a reviewable diff in the flow file.
- The flow format must represent both intents and compiled channel details (`intent` plus channel fields).
- Runs report `not_compiled` steps explicitly, so an uncompiled intent is visible, not silently skipped.

## Alternatives considered

- **LLM drives every action at run time.** Rejected for cost, latency, flakiness and auditability.
- **No AI.** Rejected: authoring and maintenance effort is the main pain point we are solving.
