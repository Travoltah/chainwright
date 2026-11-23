# 0010: The run engine is a library shared by the CLI and the orchestrator

- Status: Accepted
- Date: 2026-11-22

## Context

Flows run from developers' terminals, from CI, and (later) from the platform's Temporal orchestrator.
If each path had its own execution logic, results would differ between local and platform runs.

## Decision

All execution semantics (interpolation, extraction, assertions, retries, timeouts, statuses, masking)
live in `@chainwright/engine` as a plain library with a channel-adapter interface. The CLI calls it
directly today; Temporal activities will call the same functions. Adapters are registered per environment:
in-process for the CLI, or adapters that dispatch to remote runners for the platform.

## Consequences

- One behaviour everywhere, documented once in [engine.md](../architecture/engine.md).
- The engine must stay free of platform concerns (databases, HTTP servers, queues).
- Orchestrator features such as durable waits wrap the engine rather than replace it; step-level
  execution may later be exposed separately from `runFlow` so each step can be its own activity.

## Alternatives considered

- **Execution only inside the platform:** blocks local runs and CI use without the full stack.
