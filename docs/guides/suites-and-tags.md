# Suites and tags

A **suite** is a set of flows run together with one summary, one report and one exit code. You pick the
flows with folders and **tags**, so there are no suite files to maintain: tag a flow `smoke` and every
smoke run includes it.

```bash
cw run flows/ --tags smoke --env-file env/qa.yaml --junit reports/smoke.xml
```

## 1. Tag your flows

```yaml
flow: Agent cash-out, end to end
id: payments.cash-out
tags: [smoke, payments, release-blocking]
```

A suggested set of tags:

| Kind | Examples | Used for |
|---|---|---|
| Depth | `smoke`, `regression`, `nightly` | How often and when a flow runs |
| Gate | `release-blocking` | Flows that must pass before a release |
| Area | `payments`, `lending`, `onboarding` | Team or business area |
| State | `wip`, `flaky`, `quarantined` | Flows to leave out of gates |
| Channel | `ussd`, `mobile` | Runs that need special infrastructure |

Tags are matched without regard to case.

## 2. Choose flows

| Option | Selects |
|---|---|
| `cw run flows/` | Every flow under `flows/` |
| `cw run flows/payments flows/lending` | Every flow under both folders |
| `--tags smoke` | Flows tagged `smoke` |
| `--tags smoke,payments` | Flows tagged `smoke` **or** `payments` |
| `--tags smoke --tags payments` | Flows tagged `smoke` **and** `payments` |
| `--exclude-tags wip,flaky` | Leaves out flows tagged `wip` or `flaky` |

Preview a selection without running it:

```bash
cw list flows/ --tags release-blocking --exclude-tags wip
```

```
Agent cash-out, end to end  payments.cash-out  #smoke #payments #release-blocking
    flows/payments/cash-out.flow.yaml · 7 step(s) · Database, USSD, API, SMS, Web, 2 data row(s)

1 flow(s) match release-blocking; not wip
```

`cw list --json` prints the same information for scripts.

## 3. Run the suite

```bash
cw run flows/ --tags release-blocking --exclude-tags wip --env-file env/staging.yaml --junit reports/gate.xml
```

```
Running 2 flow(s) matching release-blocking; not wip from flows/

[1/2] Agent cash-out, end to end (flows/payments/cash-out.flow.yaml)
  Row 1: Gold wallet, Nairobi agent
    ✓ dial [USSD] ...
  → passed 4.1 s

[2/2] Loan disbursement (flows/lending/disbursement.flow.yaml)
  ✗ verify_api [API] ...
  → failed 1.2 s

Summary
  ✓ passed     Agent cash-out, end to end  4.1 s · flows/payments/cash-out.flow.yaml
  ✗ failed     Loan disbursement  1.2 s · flows/lending/disbursement.flow.yaml

Suite failed: 1 of 2 flow(s) passed, 1 failed, 0 incomplete in 5.3 s
```

## How suites run

- Flows run **one after another**, in path order (or several at once; see [Running flows at the same time](#running-flows-at-the-same-time)). Flows with datasets run once per row, as usual.
- **Every selected flow runs**, unless you add `--fail-fast`, which stops after the first failed flow and
  lists the rest as "not run".
- **Broken flow files fail the suite.** A file in the selected folders that has errors is listed as
  "invalid" with its first error, and the other flows still run. Because a broken file's tags cannot be
  read, it counts even when a tag filter is used. Fix it, or move it out of the folder.
- **Status:** `failed` if any flow failed or a file is invalid; `incomplete` if nothing failed but a flow
  has plain-English steps that are not compiled yet; otherwise `passed`. Exit codes follow the same rule.
- **Reports:** one JUnit test suite per flow (and per data row), plus a suite for invalid files and one for
  flows not run. The top-level name is the tag filter, for example `smoke`.
- The environment file, secrets and database connections are shared by every flow in the suite.

`--data` and `--row` apply to a single flow file, so they are not accepted for suites.

## Running flows at the same time

`--parallel-flows <n>` lets up to `n` flows of the suite (1 to 16) run at the same time; each flow that ends
makes room for the next one in path order:

```bash
cw run flows/ --tags smoke --parallel-flows 4
```

- Use it only for flows that **do not share test data**: two flows that use the same account or record at the
  same moment can fail at random. Without the option, flows run one after another.
- Each flow is printed as one block when it ends, so flows appear in the order they finish. The summary, JSON,
  JUnit and evidence keep path order.
- Each flow's rows still follow its own `parallelRows` ([Test data](test-data.md#running-rows-at-the-same-time)),
  so up to `n × parallelRows` runs can be in progress at once. Database connections are shared, so steps may
  wait for a free connection when a pool is smaller than that.
- With `--fail-fast`, no flow starts after one fails; flows already running finish and appear in the results.

In the studio, the run form for several tests and the pull request checks form have a **Tests at the same time**
field, and the run page shows the setting when it is more than 1. Runs started through the API take the same choice
as `parallelFlows` in the run request, and schedules and pull request checks store it with what they run (see the
[control-plane API](../architecture/control-plane.md)).

## Flow ids must be unique

Reports and history identify flows by `id`, so `cw validate` reports an error when two files use the same id.
