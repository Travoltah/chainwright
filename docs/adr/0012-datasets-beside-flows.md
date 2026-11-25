# 0012: Datasets live beside flows; rows run isolated and one after another

- Status: Accepted
- Date: 2026-11-24

## Context

Processes must be tested for many cases (customer tiers, amounts, agents). Copying a flow per case
multiplies maintenance. Test data also has to be reviewable, and testers often keep cases in spreadsheets.

## Decision

- A flow's `data:` names a CSV, YAML or JSON file relative to the flow file (with `#name` for named sets),
  or lists rows inline. Datasets are versioned in Git next to their flows.
- The flow runs once per row. Each row is an independent run with its own saved values; adapters and
  their connections are shared across rows.
- Rows run one after another, and every row runs even when an earlier one fails.
- `--data` swaps the dataset per environment; `--row` reruns one row while keeping its original number.

## Consequences

- One flow covers many cases, and results name the failing case (`_label`).
- Running in sequence is slower than parallel but safe against shared test environments, where parallel
  rows could fight over the same accounts. Parallel rows are a later, opt-in feature.
- Datasets generated from databases or the test data manager (planned) will plug in behind the same `data:` field.

## Alternatives considered

- **Datasets only in the platform database:** not reviewable and not usable from the CLI.
- **Rows share state:** would allow one row to break the next; rejected for predictability.
