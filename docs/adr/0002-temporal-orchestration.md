# 0002: Temporal for durable flow orchestration

- Status: Accepted
- Date: 2026-11-22

## Context

Cross-channel flows wait on slow, asynchronous systems: an SMS may arrive after a minute, a callback
after several. Runs must survive worker restarts, retry individual steps, run branches in parallel and
always run cleanup. Building this on a plain job queue means re-implementing durable state machines.

## Decision

Use Temporal workflows to orchestrate runs. Each step executes as an activity that calls the run engine
library ([0010](0010-engine-as-library.md)) and the channel runners.

## Consequences

- Durable timers, retries and resumption after crashes come built in.
- Temporal runs in the Compose stack (`temporalio/auto-setup`) and stores its data in Postgres.
- Engineers need to learn Temporal's determinism rules for workflow code.

## Alternatives considered

- **BullMQ or plain queues:** simpler, but no durable multi-step state; we would rebuild Temporal badly.
- **AWS Step Functions:** cloud-specific; breaks the on-premises requirement.
