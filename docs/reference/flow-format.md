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
requirement: JIRA:PAY-412             # optional: link to the requirement this flow covers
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
| `sms` | `waitFor: { to, from, contains, timeout }`: wait for an SMS to `to` (the phone number) that arrived after the run started and that no earlier SMS step of the run matched, optionally from the sender id `from` and containing `contains`, for up to `timeout` (default 30s). Phone numbers and sender ids are compared without spaces, dashes or a leading `+`; `contains` is case-sensitive. See [SMS steps](../guides/sms.md). | Available in `cw run` (API and studio: build plan 9.4) |
| `web` | `actions`: list of single-key actions (`goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `waitFor`, `expect`, `read`, `screenshot`) with element targets. See [Web steps](../guides/web.md). | Available (Playwright) |
| `mobile` | `actions` (list of compiled UI actions) | Planned |
| `perf` | `profile: { users, duration, rampUp, thresholds }` and `request` | Planned |

What each channel returns as output (and so what `extract` and `assert` can read):

| Channel | Output data |
|---|---|
| `api` | `status` (number), `ok` (true for 2xx), `headers`, `body` (parsed JSON, else text), `durationMs`. Regex extraction reads the raw response body. |
| `web` | `url`, `title`, `values` (everything saved with `read` actions). Regex extraction reads the page's visible text. |
| `db` | `rows` (list of column → value maps), `rowCount`, `columns`, `durationMs`. Postgres `numeric`/`bigint` arrive as numeric text; timestamps as ISO 8601 UTC text. Regex extraction reads the rows as JSON. |

| `ussd` | `screens` (each `{ reply, screen }` in order), `finalScreen` (the last screen, without `CON`/`END`), `ended` (true when the application closed the session), `sessionId`, `durationMs`. Regex extraction reads `finalScreen`. A session that ends before every reply is sent fails the step. |

| `sms` | `id` (the inbox's message id), `text`, `from`, `to`, `receivedAt` (ISO time), `waitedMs` (how long the attempt waited for it). Regex extraction reads `text`. No matching message within the timeout fails the step, with the latest messages to that number as evidence. |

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
- There are no function calls; flow files cannot run code.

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

A query dataset (`connection`, optional, default `default`; `query`; `params`, optional) must be a `SELECT` or
`WITH ... SELECT`; every `:name` in it needs a value in `params`, and `params` may use only `${env.*}`,
`${secrets.*}` and context values. Each result row is a data row (at most 500). The query runs when the
run starts, from `cw run`, the studio, the API, schedules and pull request checks alike.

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
