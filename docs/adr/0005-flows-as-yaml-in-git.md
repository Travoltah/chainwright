# 0005: Flows are YAML files stored in the customer's Git repository

- Status: Accepted
- Date: 2026-11-22

## Context

Tests must be reviewable, versioned and branchable, and customers dislike lock-in. Business testers
need a no-code view; engineers want text they can diff and edit.

## Decision

The source of truth for each flow is a `*.flow.yaml` file in the customer's Git repository, defined by
`packages/flow-schema`. The studio's plain-English and visual views edit the same file. AI repairs and
generated tests arrive as pull requests or reviewable diffs.

## Consequences

- Standard code review, branching and history apply to tests.
- The schema must stay readable by people and stable across versions; breaking changes need a migration.
- Validation must give precise, line-numbered messages (built into `parseFlow`).

## Alternatives considered

- **Database-only storage:** easier for the studio, but no review, branching or portability.
- **A programming-language DSL:** powerful, but excludes non-coders.
