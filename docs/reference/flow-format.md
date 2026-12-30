# Flow format reference

A **flow** is one business process tested end to end. Flows are YAML files named `*.flow.yaml`
and are stored in Git. The schema lives in `packages/flow-schema/src/schema.ts`; this page must match it.

Check a file at any time with `cw validate <path>`.

## File structure

```yaml
flow: Agent cash-out, end to end      # required: readable name
id: payments.cash-out                 # required: lowercase words separated by dots or hyphens
description: Optional longer text
tags: [smoke, payments]               # optional: used to pick suites
requirement: JIRA:PAY-412             # optional: link to the requirement this flow covers; TestRail:C12, Zephyr:PAY-T12 or Xray:PAY-12 sends results there
data: datasets/subscribers.yaml#active_wallet   # optional: run once per row (see Test data below)
parallelRows: 4                       # optional: let up to 4 rows run at the same time (1-16; default 1)
context:                              # optional: named values every step can use as ${name}
  amount: 500
  fee: 10

setup: []                             # optional: steps that prepare the run
steps: []                             # required: at least one step
teardown: []                          # optional: cleanup steps that always run
```

Unknown keys are rejected, so typos such as `intnet:` are caught by validation.

## Steps

Every step has an `id` and a `channel`, plus either:

- **channel details** (an *explicit* step that runs today if its channel runner exists), or
- an **`intent`** in plain English (compiled into channel details by the AI author, which is planned).

A step may have both; the details are used to run it and the intent documents it.

### Fields every step accepts

| Field | Type | Meaning |
|---|---|---|
| `id` | text, required | Unique in the flow. Starts with a lowercase letter; lowercase letters, digits and `_` only. Other steps use it to read this step's values. |
| `channel` | required | One of `web`, `api`, `db`, `ussd`, `sms`, `mobile`, `perf`. |
| `name` | text | Plain-English sentence shown in the business view and in reports. |
| `intent` | text | Plain-English description of what the step does. |
| `expected` | text | The expected result in plain English, such as "The agent's balance goes down by 500". The AI author turns it into `assert` checks; it does not check anything by itself. Excel export and import use it for the *Expected result* column. |
| `extract` | map of name → rule | Values to save from the output. See [Extraction](#extraction). |
| `assert` | map of path → expected | Checks on the output. See [Assertions](#assertions). |
| `timeout` | duration | Maximum time for one attempt. Default `30s`. |
| `retry` | `{ attempts, delay }` | Try again when the step does not pass. `attempts` is 1 to 10; `delay` is a duration. Also the way to wait for something slow: `retry: { attempts: 10, delay: 1m }` checks once a minute for up to 10 minutes. Runs through the API's Temporal mode hold no worker during the delay. |
| `runAlways` | true/false | Run even after an earlier step failed. Teardown steps always run. |

Durations are written as a number and a unit: `500ms`, `30s`, `2m`.

### Channel details

| Channel | Fields | Runner status |
|---|---|---|
| `api` | `request: { method, url, headers, query, body }`. `method` defaults to `GET`. An object `body` is sent as JSON. | Available |
| `db` | `query` (one SQL statement with `:name` placeholders), `params` (a value for each placeholder), `connection` (named connection from the environment file; default `default`). See [Database steps](../guides/databases.md). | Available (Postgres, MySQL, SQL Server, Oracle) |
| `ussd` | `session` (the code to dial, such as `"*123#"`; default `ussd.serviceCode` from the environment), `msisdn` (the phone number, usually `"${data.msisdn}"`; default `ussd.msisdn`), `inputs` (the replies, in order), `expect: { finalScreen }`. See [USSD steps](../guides/ussd.md). | Available |
| `sms` | `waitFor: { to, from, contains, timeout }`: wait for an SMS to `to` (the phone number) that arrived after the run started and that no earlier SMS step of the run matched, optionally from the sender id `from` and containing `contains`, for up to `timeout` (default 30s). Phone numbers and sender ids are compared without spaces, dashes or a leading `+`; `contains` is case-sensitive. See [SMS steps](../guides/sms.md). | Available |
| `web` | `actions`: list of single-key actions (`goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `waitFor`, `expect`, `read`, `screenshot`) with element targets; `expect: { screenshot: name }` is a visual check against a baseline, or against a Figma frame with `figma: { frame, token: "${secrets.name}" }`. See [Web steps](../guides/web.md). | Available (Playwright) |
| `mobile` | `actions`: list of single-key actions (`launch`, `tap`, `fill`, `press`, `scroll`, `swipe`, `hideKeyboard`, `waitFor`, `expect`, `read`, `screenshot`) with element targets in the names people see (`{ role, name }`, `{ label }`, `{ text }`, `{ placeholder }`, `{ testId }`, `{ xpath }`), run through an Appium server named in the environment's `mobile:` section ([ADR 0061](../adr/0061-mobile-steps-with-appium.md)). The words `launch` and `hideKeyboard` can be written alone. See [Mobile steps](../guides/mobile.md). | Available (Android, `cw run`) |
| `perf` | A load test: `request` (written out, or `{ from: <api step id> }`), `profile: { users, duration, rampUp, thinkTime, thresholds }` and optionally `expect: { status }`. See [Load test steps](#load-test-steps-perf) below. | Designed ([ADR 0063](../adr/0063-load-tests-with-k6.md)); the runner is planned |

What each channel returns as output (and so what `extract` and `assert` can read):

| Channel | Output data |
|---|---|
| `api` | `status` (number), `ok` (true for 2xx), `headers`, `body` (parsed JSON, else text), `durationMs`. Regex extraction reads the raw response body. |
| `web` | `url`, `title`, `values` (everything saved with `read` actions). Regex extraction reads the page's visible text. |
| `db` | `rows` (list of column → value maps), `rowCount`, `columns`, `durationMs`. Postgres `numeric`/`bigint` arrive as numeric text; timestamps as ISO 8601 UTC text. Regex extraction reads the rows as JSON. |

| `ussd` | `screens` (each `{ reply, screen }` in order), `finalScreen` (the last screen, without `CON`/`END`), `ended` (true when the application closed the session), `sessionId`, `durationMs`. Regex extraction reads `finalScreen`. A session that ends before every reply is sent fails the step. |

| `sms` | `id` (the inbox's message id), `text`, `from`, `to`, `receivedAt` (ISO time), `waitedMs` (how long the attempt waited for it). Regex extraction reads `text`. No matching message within the timeout fails the step, with the latest messages to that number as evidence. |

| `mobile` | `values` (everything saved with `read` actions), `screen` (the visible texts of the last screen, in order), `app` (the package or bundle in front). Regex extraction reads `screen`. |

| `perf` | `requests`, `failed` (requests), `errorRate` (0 to 1), `throughput` (requests a second), `latency: { avg, p50, p90, p95, p99, max }` (milliseconds), `users` (at the peak), `durationMs`, `thresholds` (each `{ name, limit, actual, passed }`). Regex extraction reads k6's summary text. |

### Load test steps (`perf`)

A `perf` step sends one request again and again from many virtual users with [k6](https://k6.io), and passes when
the thresholds are met ([ADR 0063](../adr/0063-load-tests-with-k6.md)):

```yaml
- id: balance_under_load
  name: The balance stays fast with 50 agents
  channel: perf
  request: { from: check_balance }        # copy the request of an API step of this flow, or write one out
  profile:
    users: 50                             # virtual users at the peak (1 to 10,000)
    rampUp: 30s                           # optional: from none to 50 users
    duration: 2m                          # how long the peak lasts
    thinkTime: 1s                         # optional: each user's pause between requests
    thresholds:
      p95: 800ms                          # 95% of responses within 800 ms
      errors: 1%                          # at most 1% of requests fail
      throughput: 20/s                    # at least 20 requests a second
  expect: { status: 200 }                 # optional: a number or a list
```

| Field | Meaning |
|---|---|
| `request` | As for `api` steps (`method`, `url`, `headers`, `query`, `body`), or `{ from: <step id> }` to copy an API step's request; validation checks that step exists and is an API step with a request. `${...}` values are filled in once, when the step starts. |
| `profile.users`, `duration` | Required. Users ramp up over `rampUp`, stay for `duration`, then stop. |
| `profile.thresholds` | `avg`, `p50`, `p90`, `p95`, `p99`, `max`: response times at most (durations). `errors`: failed requests at most, as a percentage (`1%`, `0.5%`). `throughput`: requests a second at least (`20/s`). Without thresholds, the step has `errors: 1%`. |
| `expect.status` | A response with another status counts as failed. Without it, no response or a status of 400 and above does. |

A missed threshold fails the step, with each one named in plain words. The default `timeout` is
`rampUp + duration + 1m`. Load tests run only against the hosts listed in the environment's `perf:` section, within
its `maxUsers` and `maxDuration`; without that section, `perf` steps do not run. Secret values in the request reach
k6 as environment variables and are never written into the generated script.

Output for the other planned channels is documented here as each runner ships.

## Using values: `${...}`

Any text value can include `${...}`. The engine fills it in just before the step runs.

| Write | Reads |
|---|---|
| `${env.coreApi}` | A value from the environment file (`--env-file`) |
| `${secrets.pin}` | A secret (from `CW_SECRET_PIN` locally, a vault in production). Masked in all output. |
| `${data.msisdn}` | A value from the current data row |
| `${amount}` | A value from the flow's `context` |
| `${dial.txnRef}` | A value saved by an earlier step (`dial`), by extraction or from its output |

Paths can go into objects and lists: `${verify.body.items[0].id}`.

Expressions support numbers, quoted text, parentheses and `+ - * /`:

```yaml
assert:
  rows[0].balance: "${before.balance - amount - fee}"
intent: "Search for ${'Ref ' + dial.txnRef}"
```

Rules:

- When a value is exactly one `${...}`, it keeps its type (a number stays a number). Otherwise the result is text.
- Numeric text such as `"12,450.00"` counts as a number in arithmetic and comparisons.
- `+` joins text when either side is not a number.
- There are no function calls apart from the built-in generators below; flow files cannot run code.

### Generated values: `${gen.*}`

Generators make fresh values, such as a phone number no earlier run used
([ADR 0047](../adr/0047-test-data-manager.md)):

| Write | Gives |
|---|---|
| `${gen.uuid}` | A UUID |
| `${gen.digits(6)}` | 6 digits as text, leading zeros kept (1 to 32) |
| `${gen.int(100, 5000)}` | A whole number from 100 to 5000 |
| `${gen.alnum(8)}` | 8 lower-case letters and digits (1 to 64) |
| `${gen.msisdn}`, `${gen.msisdn('25670')}` | A 12-digit phone number starting with the prefix (default `2547`) |
| `${gen.email}`, `${gen.email('test.example.com')}` | `cw-<10 letters and digits>@` the domain (default `example.test`) |
| `${gen.pick('gold', 'basic')}` | One of the values |

- Arguments are literal numbers or quoted text. Generators work in `context` and in step fields, not in `data:`,
  `tags` or ids, and combine with other expressions: `${'REF-' + gen.digits(8)}`.
- Each run has a **seed**: random unless you give one (`cw run --seed`, `seed` when starting a run through the API
  or the MCP server). Schedules and pull request checks always use a new seed. The seed is shown after `cw run`,
  in `--json` output, in the JUnit report (property `chainwright.seed`) and in the API's run `selection` and
  `summary`. A seed is 1 to 64 letters, digits, `-` and `_`.
- A value depends only on the seed, the flow id, the data row and where it is written, so retries get the same
  value, each data row gets its own, and rerunning with the seed gives the same values again.
- Each place gives its own value: `${gen.msisdn}` in two steps is two numbers. To use one value in several steps,
  generate it once in `context` (`context: { msisdn: "${gen.msisdn}" }`) and read `${msisdn}`. Context values may
  generate values but not read other values, and no context value may be called `gen`.
- Values are random, not guaranteed unique: use 8 or more digits, or `gen.uuid`, where duplicates matter.

Validation catches references to unknown names, to steps that run later, and to the step itself.
For database steps it also checks that every `:name` in the query has a value in `params`.
It warns when you read a value that the referenced step does not list in `extract`.

## Test data

`data:` makes the flow run once per row; steps read the current row as `${data.name}`.

| Form | Example |
|---|---|
| CSV file (header row + rows) | `data: datasets/users.csv` |
| YAML or JSON file with one list of rows | `data: datasets/users.yaml` |
| YAML or JSON file with named sets | `data: datasets/subscribers.yaml#active_wallet` |
| Inline rows | `data: [ { msisdn: "254700000001" }, { msisdn: "254700000002" } ]` |
| Database query, run when the run starts | `data: { connection: reporting, query: "SELECT msisdn FROM wallets WHERE tier = :tier LIMIT 20", params: { tier: gold } }` |
| A data set by name: stored in the project for runs through the API, a file in `--data-sets` for `cw run` | `data: { set: customers }` |
| Rows leased from a pool, one run at a time | `data: { pool: agents, take: 1, wait: 10m }` |

A query dataset (`connection`, optional, default `default`; `query`; `params`, optional) must be a `SELECT` or
`WITH ... SELECT`; every `:name` in it needs a value in `params`, and `params` may use only `${env.*}`,
`${secrets.*}` and context values. Each result row is a data row (at most 500). The query runs when the
run starts, from `cw run`, the studio, the API, schedules and pull request checks alike.

**Data sets** ([ADR 0047](../adr/0047-test-data-manager.md)):

- `data: { set: <name> }` runs once per row of a named data set. Names are lower-case letters, digits, `-` and
  `_` (at most 64). `cw run`, `cw validate` and `cw list` read `<name>.csv`, `.yaml`, `.yml` or `.json` (one list
  of rows) from `--data-sets <folder>`, default `data-sets` in the current folder; two files for one name is an
  error, and a missing file is a warning in `cw validate` and stops that flow in `cw run`.
- Runs through the API, the studio, schedules and pull request checks read the data set stored in the project
  (uploaded as CSV, YAML or JSON with `PUT /v1/projects/:projectId/data-sets/:name`). The rows are copied into
  the run when it starts, and the run records the data set's hash in `selection.dataSets`, so changing the data
  set later never changes a past run. A data set that does not exist stops only that flow.
- **Cells never hold secret values**, in any kind of dataset. A cell `secret:<name>` is a reference: when a step
  reads it, the run reads the secret (`CW_SECRET_<NAME>` locally) and masks it, so `${data.pin}` works for an
  agent whose PIN is in the vault. A value in a column whose name ends in a secret word (`pin`, `password`,
  `token`, `otp`, `secret`, ...) is an error, as is a reference that is not a valid secret name.

**Pools** ([ADR 0047](../adr/0047-test-data-manager.md)):

- `data: { pool: <name> }` reads the data set `<name>` (from `--data-sets` for `cw run`, as above) and leases its
  rows instead of sharing them. The flow runs `take` times (a whole number from 1 to 16, default 1); each run
  leases a free row before its first step, reads it as `${data.*}`, and releases it after its teardown steps.
  `parallelRows` lets several of those runs go at once, each on its own row.
- **A leased row belongs to one run at a time.** Other parallel runs and flows that lease from the same pool wait
  for a free row, up to `wait` (a duration of at most `60m`, default `10m`). A run that gets no row in time fails
  without running a step, with a message naming the pool and the flows holding its rows; the other runs go on.
- A `_key` column names each row (keys must be unique); without one, the row's position does. `_label` names it in
  output and reports, and each run's result records the row it leased (`lease: { pool, key }`).
- Validation warns when `take` is more than the pool's rows, since some runs then wait for others.
- `cw run` leases only within its own process: parallel rows and flows of one run never share a row, but separate
  `cw run` processes do not coordinate. `--row` does not apply to pools, and `--data` replaces the pool with its
  own rows.
- Runs through the API lease rows of the project's stored data set in Postgres, shared by every run: 5-minute
  leases renewed every minute, so a crashed run's rows come free. `row` is refused for pool flows. Runs in
  Temporal and scheduled runs lease the same way; while waiting they look for a free row every 15 seconds.
- Secret references work in pools as in data sets.

File paths are relative to the flow file. A `_label` column names the row in output and reports.
Rows run one after another and do not share saved values. Validation warns when a row lacks a column
the steps read. Full guide: [Test data](../guides/test-data.md).

`parallelRows: <n>` (a whole number from 1 to 16) lets up to `n` rows run at the same time. Set it only when
rows do not touch the same records. It has no effect without `data:` (validation warns). `cw run`, the API
and the orchestrator all follow it.

## Extraction

`extract` saves values from a step's output under a name that later steps read as `${stepId.name}`.

| Rule | Example | Saves |
|---|---|---|
| Path | `body.ref`, `$.body.items[0].id`, `path:status` | The value at that path in the output data |
| Pattern | `"regex:Ref[: ]+(\\w+)"` | The first capture group, or the whole match if there is none, from the output text |

A step's output data is also readable by later steps, so `${verify_api.status}` works without extraction.
Extraction makes the dependency explicit and is checked by validation.

## Assertions

`assert` maps a path in the output to what you expect there. Every entry is checked; the step fails if any does not pass.

| Expected | Passes when |
|---|---|
| A plain value: `200`, `COMPLETED`, `"${amount}"` | The value matches. Numbers and numeric text compare as numbers (`500` equals `"500.00"`); objects and lists compare deeply. |
| `exists` / `absent` | The path has a value / has none |
| `contains:<text>` | The value, as text, contains `<text>` |
| `matches:<pattern>` | The value matches the regular expression |
| `not:<value>` | The value does not match `<value>` |
| `eq:<value>` | The value matches `<value>` (use when the value itself starts with a keyword) |
| `gt:<n>` `gte:<n>` `lt:<n>` `lte:<n>` | Numeric comparison |

Spaces around the value of `not:`, `eq:` and the numeric matchers are ignored (`eq: COMPLETED` is `eq:COMPLETED`);
`contains:` and `matches:` use the text exactly as written.

Failure messages say what was expected and what was found, for example
`body.state: expected to be "COMPLETED", got "REVERSED"`.

For USSD, `expect.finalScreen` is a shorthand for an assertion on the `finalScreen` output.

## YAML tips

- Quote values that contain `${`, `:`, `#`, `*`, `[`, `]`, `{` or `}`: `session: "*123#"`, `url: "${env.api}/x"`.
- Inside inline maps `{ ... }`, keys and values with brackets must be quoted: `extract: { balance: "rows[0].balance" }`,
  `assert: { "rows[0].total": 42 }`. Or write the map on separate lines, where no quotes are needed. Validation
  explains this when it happens.
- In double-quoted YAML, a regex backslash is written twice: `"regex:Ref (\\w+)"`.
- Use `>` for long plain-English intents; line breaks are folded into spaces.

## Secrets

Never write a password, PIN or token directly in a flow. Use `${secrets.name}`.
Validation warns when a key such as `password`, `pin`, `token`, `apiKey` or `Authorization` has a literal value.

## Full example

See [`examples/flows/payments/cash-out.flow.yaml`](../../examples/flows/payments/cash-out.flow.yaml)
for a cross-channel flow and [`examples/flows/public-api-smoke.flow.yaml`](../../examples/flows/public-api-smoke.flow.yaml)
for one you can run today.
