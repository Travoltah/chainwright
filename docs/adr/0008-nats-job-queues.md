# 0008: NATS JetStream for runner job queues

- Status: Superseded by [0017](0017-orchestrated-runs.md): Temporal task queues route steps to workers, and NATS left the Compose stack
- Date: 2026-11-22

## Context

The orchestrator hands step jobs to channel runners (web, telco, mobile, performance) that scale
independently. Kubernetes autoscaling (KEDA) should react to queue depth.

## Decision

Use NATS with JetStream for durable job queues and run events. Confirm when the first separate runner is built.

## Consequences

- Lightweight, durable, supported by KEDA.
- Another component to operate (already in the Compose stack).

## Alternatives considered

- **Temporal task queues only:** may be sufficient; to be evaluated when runners are split out.
- **Kafka:** heavier than needed at this stage.
