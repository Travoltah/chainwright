# 0013: Suites are chosen by folders and tags, not suite files

- Status: Accepted
- Date: 2026-11-24

## Context

CI needs to run many flows at once (smoke on every pull request, release-blocking before a release).
Many tools keep suite definition files that list tests; those lists drift as tests are added, renamed or removed.

## Decision

- A suite is whatever a command selects: paths (files and folders) plus tag filters.
  Commas inside one `--tags` mean OR; repeating `--tags` means AND; `--exclude-tags` removes.
- `cw run` with one file and no tag filter keeps the single-flow behaviour; anything else is a suite with
  one summary, one JUnit report and one exit code. `cw list` previews a selection.
- Flows in a suite run one after another and share adapters. Every flow runs unless `--fail-fast` is given.
- An invalid flow file in the selected paths fails the suite and is reported, but does not stop other flows.
- Flow ids must be unique across files.

## Consequences

- Adding a tag is enough to add a flow to every matching pipeline; there is nothing else to update.
- A broken file anywhere in the selected folders fails gated runs. This is intentional: silently skipping
  a release-blocking flow because its file broke would be worse.
- Named suites with fixed membership, scheduling and parallel execution belong to the platform (planned)
  and can be built on the same selection rules.

## Alternatives considered

- **Suite files listing flows:** explicit, but they drift and duplicate information already in tags.
- **Skipping invalid files:** quieter, but hides broken release-blocking tests.
