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

**A named data set**, when several flows share the same rows and you want to refer to them by name instead of
by path. Put `agents.csv` (or `.yaml`, `.yml`, `.json`: one list of rows) in a `data-sets` folder where you run
`cw`, and write:

```yaml
data: { set: agents }
```

`cw run --data-sets test-data/qa` reads them from another folder, for example one folder per environment;
`cw validate` and `cw list` take the same option.

Runs from the studio, the API, schedules and pull request checks read data sets stored in the project instead,
so the test data can change without changing the flows. Upload one from the same file:

```bash
curl -X PUT http://127.0.0.1:3000/v1/projects/payments/data-sets/agents -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d "$(jq -Rs '{format: "csv", content: .}' data-sets/agents.csv)"
```

You can also create it in the studio: **Test data**, **New data set**, then paste the CSV ([the studio guide](studio.md#test-data)).
Each run copies the rows when it starts and records the data set's hash, so a past run's record never changes.
Uploading needs the Author role; the [control-plane reference](../architecture/control-plane.md#data-sets-built-in-slice-113b-adr-0047)
has the details.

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
- Never put passwords, PINs or tokens in datasets; see [Secrets in rows](#secrets-in-rows).
- Datasets live in Git with the flows, so changes to test data are reviewed like any other change.

## Secrets in rows

When each row needs its own secret, such as each agent's PIN, write a **reference** in the cell instead of the
value:

```csv
_label,agent,pin
Agent 7,40211,secret:agent_07_pin
Agent 8,40212,secret:agent_08_pin
```

`${data.pin}` then gives the secret `agent_07_pin` for the first row (`CW_SECRET_AGENT_07_PIN` when running
locally), masked as `••••` in all output and reports. A row whose secret is not set fails at the step that reads
it, with a message naming the variable to set.

Datasets never hold secret values: a value in a column whose name ends in a secret word (`pin`, `password`,
`token`, `otp`, `secret`, `apiKey`, ...) is an error in `cw validate` and `cw run`, in files, inline rows, data
sets and `--data` alike.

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
started through the API show the seed in `selection.seed` and take it as `seed`. In the studio, the run page shows
the seed, and **Run again with the same values** starts the same tests with it ([the studio guide](studio.md#runs)). The
[flow format reference](../reference/flow-format.md#generated-values-gen) lists every generator.

## Accounts that only one test uses at a time (pools)

Some test data cannot be shared: two tests that log in as the same agent at the same time lock each other out, or
see each other's balance changes. Put those accounts in a data set and use it as a **pool**: each run of the flow
leases one row, and no other run gets that row until it is released after teardown.

```csv
_key,_label,msisdn,pin
agent-07,Agent 7,254700000007,secret:agent_07_pin
agent-08,Agent 8,254700000008,secret:agent_08_pin
```

```yaml
flow: Agent float top-up
id: agents.float-topup
data: { pool: agents, take: 1, wait: 10m }
steps:
  - id: login
    channel: api
    request:
      method: POST
      url: "${env.api}/agents/login"
      body: { msisdn: "${data.msisdn}", pin: "${data.pin}" }
```

- Save the file as `data-sets/agents.csv` (or in the folder you give `--data-sets`). `_key` names each account and must be
  unique; `_label` names it in the output.
- `take` (1 to 16, default 1) is how many times the flow runs, each on a different leased row; with
  `parallelRows` several of those runs go at once.
- `wait` (default `10m`, at most `60m`) is how long a run waits when every row is leased. Then it fails with a
  message naming the pool and the flows holding its rows: add accounts to the pool, or run fewer flows at once.
- Mix pools with [generated values](#fresh-values-for-every-run) when a flow needs a fixed account but fresh
  customer details: lease the agent, generate the customer.

`cw run` leases within its own process, so its parallel flows and rows never share an account. Two `cw run`
commands started at the same time do not know about each other's leases. Runs through the API lease in the
control plane's database instead, so every run shares one set of leases: upload the pool as a data set
(`PUT /v1/projects/<project>/data-sets/agents`, see [the control plane](../architecture/control-plane.md#data-sets-built-in-slice-113b-adr-0047)) and start runs as
usual. This works the same whether the API runs flows in-process or in Temporal workers, and for scheduled
runs; in Temporal a run waiting for a free row looks again every 15 seconds and holds no worker while it waits.
The studio's **Test data** page shows which run holds which row, and an Author can release the row of a stuck run
there (or with `DELETE /v1/projects/<project>/data-sets/agents/leases/<lease id>`).
