# 0003: TypeScript across the stack

- Status: Accepted
- Date: 2026-11-22

## Context

The platform spans a web studio, an API, workers, agents, runners and a CLI. Playwright, the main web
driver, is native to TypeScript. A small team benefits from one language and shared types (for example,
the flow schema is used by the studio, CLI, engine and agents).

## Decision

Write the platform in TypeScript (strict mode, ES modules). Add a Python sidecar only if a specific ML
need cannot be met in TypeScript.

## Consequences

- One toolchain and hiring profile; types shared through workspace packages.
- Some data and ML libraries are stronger in Python; a sidecar remains possible.

## Alternatives considered

- **Python for agents, TypeScript elsewhere:** two toolchains and duplicated schemas.
- **Go for the control plane:** fast, but loses shared types with the studio and Playwright runners.
