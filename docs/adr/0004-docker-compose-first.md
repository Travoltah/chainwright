# 0004: Docker Compose first, Kubernetes when scale or on-premises needs it

- Status: Accepted
- Date: 2026-11-22

## Context

The platform needs several services and infrastructure components. Kubernetes gives autoscaled runner
grids, isolation and a standard on-premises install, but adds operational cost that would slow the MVP.

## Decision

Containerise every service from day one and run development, demos and early customers on Docker Compose.
Keep services stateless and configured through environment variables. Move to managed Kubernetes with
Helm and KEDA (runner autoscaling on queue depth) when CI needs more than about 20 parallel runners,
when SaaS multi-tenancy starts, or for the first on-premises customer.

## Consequences

- One `docker compose up` gives a full local stack.
- The same images move to Kubernetes without changes.
- Compose has no autoscaling; runners scale manually with `--scale` until the move.

## Alternatives considered

- **Kubernetes from day one:** rejected for MVP speed.
- **No containers until later:** rejected; retrofitting containers is harder than starting with them.
