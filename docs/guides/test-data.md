# Test data: running a flow once per row

A dataset is a list of rows. When a flow has a dataset, it runs once per row, and each step reads the
current row's values as `${data.name}`. Use it to cover different customers, products or amounts with
one flow instead of many copies.

```
Row 1: Gold wallet, Nairobi agent      ✓ passed
Row 2: Basic wallet, Mombasa agent     ✗ failed   ← rerun with --row 2
```

## 1. Choose where the rows live

**A CSV file** (easiest to edit in Excel or Google Sheets). The first row names the columns:

```csv
_label,msisdn,tier,amount
Gold wallet,254700000001,gold,500
Basic wallet,254700000002,basic,50
```

**A YAML or JSON file**, either one list of rows, or several named sets in one file:

```yaml
# datasets/subscribers.yaml
active_wallet:
  - { _label: Gold wallet, msisdn: "254700000001", tier: gold }
  - { _label: Basic wallet, msisdn: "254700000002", tier: basic }
suspended_wallet:
  - { _label: Suspended after fraud check, msisdn: "254700000009", tier: basic }
```

**Inline in the flow**, for a handful of rows:

```yaml
data:
  - { msisdn: "254700000001", amount: 500 }
  - { msisdn: "254700000002", amount: 50 }
```

**A database query**, when the right customers are whoever is in the test database today. The query runs once,
when the run starts, and each result row becomes a data row:

```yaml
data:
  connection: reporting          # optional: a connection under databases: in the environment file; default "default"
  query: SELECT msisdn, tier AS _label FROM wallets WHERE tier = :tier AND region = :region LIMIT 20
  params: { tier: gold, region: "${env.region}" }
```

- The query must be a `SELECT` (or `WITH ... SELECT`); it runs on the connection as configured, read-only by default.
- `:name` values come from `params`, which may use `${env.*}`, `${secrets.*}` and context values. Steps and
  `${data.*}` do not exist yet when the query runs.
- Column names become the row's names: `SELECT msisdn` gives `${data.msisdn}`; name a column `_label` to name rows.
- At most 500 rows (each row is a separate run). A query that returns none, or more than 500, stops the flow
  with a message; use `WHERE` or `LIMIT` to narrow it.
- If the query fails, only that flow cannot run; in a suite the other flows still run.
- Runs from `cw run`, the studio, the API, schedules and pull request checks all run the query when the run
  starts, with the run's environment (its `databases:` and secrets). The run keeps each row's values, so a
  failure can be repeated later with `--data` or inline rows even after the database has changed.

## 2. Point the flow at it

```yaml
flow: Agent cash-out, end to end
id: payments.cash-out
data: datasets/subscribers.yaml#active_wallet    # or datasets/subscribers.csv
steps:
  - id: dial
    channel: ussd
    session: "*123#"
    inputs: ["2", "${data.agent}", "${data.amount}", "${secrets.pin}"]
```

- File paths are relative to the flow file, so keep datasets next to the flows that use them
  (for example `flows/payments/datasets/`).
- `#name` picks a named set from a YAML or JSON file. CSV files have no named sets.

## 3. Name your rows

Add a `_label` column so results say which case failed ("Basic wallet") instead of "row 2".
`_label` is an ordinary column; steps can read it as `${data._label}` too.

## 4. Run it

```bash
cw run flows/payments/cash-out.flow.yaml --env-file env/staging.yaml
cw run flows/payments/cash-out.flow.yaml --env-file env/staging.yaml --row 2      # one row only
cw run flows/payments/cash-out.flow.yaml --env-file env/qa.yaml --data qa-subscribers.csv
```

- `--row N` runs only row N (counting from 1), keeping its number in the output and reports.
- `--data <file>` replaces the flow's dataset for this run. Its path is relative to where you run `cw`.
  Use it when QA and staging need different customers.

## How rows run

- **One after another**, in file order, unless the flow sets `parallelRows` (below).
- **Isolated.** Each row is a fresh run: values saved by steps (`${dial.txnRef}`) never carry over to the next row.
  Database connections are shared, so rows run quickly.
- **Every row runs**, even after one fails, and each row's cleanup (teardown) runs.
- **Defaults.** Values in the environment file's `data:` section apply to every row; a row's own value wins.
- **Result.** The run fails if any row fails; it is incomplete if no row failed but one was incomplete; otherwise it passes.
- **Reports.** JUnit output has one test suite per row, named `<flow> [<row label>]`, so CI shows the failing case.

## Running rows at the same time

Long datasets run faster when several rows run at once. Add `parallelRows` to the flow:

```yaml
data: datasets/subscribers.yaml#active_wallet
parallelRows: 4      # up to 4 rows at the same time (1-16)
```

Only do this when rows are independent: each row uses its own customer, account or order. Rows that run
together see each other's changes, so two rows debiting the same wallet would fail in ways that never happen one
at a time.

- `cw run --parallel-rows 2` overrides the flow for one run; `--parallel-rows 1` runs one at a time.
- Output shows each row as one block when it finishes, so rows appear in the order they finish. JSON, JUnit and
  evidence keep dataset order.
- Rows share database connections. Give the connection a `maxConnections` at least as large as `parallelRows`,
  or queries wait for a free connection (the wait counts toward the step's timeout).
- Each row still gets its own browser session for web steps.
- Runs started from the studio, the API, schedules and pull request checks follow `parallelRows` too. While rows
  run together, the studio's live view shows each step when it finishes rather than while it runs.

## Checks before running

`cw validate` checks a data query without running it: it must be a `SELECT`, every `:name` needs a value in
`params`, and `params` may only use `${env.*}`, `${secrets.*}` and context values. Missing columns are reported
when `cw run` has the rows.

`cw validate` loads each dataset file and reports:

- an **error** when the file is missing, cannot be parsed, is empty, has a CSV row with the wrong number of
  values, or the `#name` set does not exist (the message lists the sets that do);
- a **warning** when a row has no value for a column the steps read, for example
  `Row 2 (Basic wallet) has no "amount", which the steps read as ${data.amount}`.

`cw run` repeats the column check, counting environment-file `data:` defaults.

## Tips

- CSV values are text. Numeric text such as `500` or `"12,450.00"` still works in arithmetic and comparisons.
- Quote phone numbers and codes in YAML (`"254700000001"`) so they stay text and keep leading zeros.
- Never put passwords, PINs or tokens in datasets; use `${secrets.name}`.
- Datasets live in Git with the flows, so changes to test data are reviewed like any other change.

## Fresh values for every run

When a test creates something (a customer, an order, a payment reference), a fixed value in a dataset clashes
with the data the last run left behind. Generate it instead:

```yaml
context:
  msisdn: "${gen.msisdn}"        # one new phone number for the whole flow
steps:
  - id: register
    channel: api
    request:
      method: POST
      url: "${env.api}/customers"
      body: { msisdn: "${msisdn}", reference: "REF-${gen.digits(8)}" }
```

Each data row gets its own values. After the run `cw run` prints its seed:

```text
Seed 3f9a1c0b7e2d4a65: run again with --seed 3f9a1c0b7e2d4a65 for the same generated values.
```

Run again with `--seed 3f9a1c0b7e2d4a65` to send exactly the same values, for example to reproduce a failure. Runs
started through the API show the seed in `selection.seed` and take it as `seed`. The
[flow format reference](../reference/flow-format.md#generated-values-gen) lists every generator.

## Coming next

The rest of the test data manager (build plan M11, [ADR 0047](../adr/0047-test-data-manager.md)) adds data sets
stored in the project (`data: { set: customers }`), and pools of accounts that only one test uses at a time
(`data: { pool: agents }`). The [flow format reference](../reference/flow-format.md#test-data) describes them.
