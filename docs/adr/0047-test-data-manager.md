# 0047: Test data comes from seeded generators, data sets stored per project, and leased account pools

- Status: Accepted
- Date: 2026-12-22

## Context

Flows already read test data from files next to them, inline rows and database queries
([test data guide](../guides/test-data.md)). Three needs are left (build plan M11):

- **Fresh values.** A registration flow needs a phone number, reference or email that no earlier run used, or the
  system under test refuses it as a duplicate. Today people edit the file before each run, or hard-code values that
  only work once.
- **Data that lives with the project, not the repository.** Teams that run tests from the studio or the API, or
  whose flows come from GitHub, want to change customer lists and amounts without a commit, and to share one list
  across flows.
- **Accounts that only one test may use at a time.** A cash-out needs an agent account with float. Two runs (or two
  parallel rows or flows of one run, ADR 0036) that use the same agent at the same time change each other's balances,
  so balance checks fail at random.

Constraints: flow files must not run code; reruns must be reproducible, so a failure can be replayed with the same
values; Temporal workflows must stay deterministic; secret values must never be stored in data, as in environments
(ADR 0016); `cw run` must keep working without the control plane.

## Decision

### 1. Generators: `${gen.*}` in expressions, seeded per run

- A fixed set of built-in generators, written like paths with literal arguments. They are the only calls the
  expression language accepts; there are still no user functions and no `eval`.

  | Generator | Gives | Example |
  |---|---|---|
  | `gen.uuid` | A version 4 UUID | `9b2f...-4e1c-...` |
  | `gen.digits(n)` | `n` digits (1 to 32) as text, leading zeros kept | `gen.digits(6)` gives `"042917"` |
  | `gen.int(min, max)` | A whole number from `min` to `max`, both included | `gen.int(100, 5000)` |
  | `gen.alnum(n)` | `n` lower-case letters and digits (1 to 64) | `"k3v9q0"` |
  | `gen.msisdn` / `gen.msisdn(prefix)` | A 12-digit phone number starting with `prefix` (default `2547`) | `"254712345678"` |
  | `gen.email` / `gen.email(domain)` | `cw-<10 letters and digits>@<domain>` (default `example.test`) | `cw-a81k2m0q7z@example.test` |
  | `gen.pick(a, b, ...)` | One of the given values | `gen.pick('gold', 'basic')` |

  Arguments are literal numbers or quoted text, never paths, so a generator's value depends only on the seed and
  where it is written. Generators can be combined with other expressions: `${'REF-' + gen.digits(8)}`.

- **Where:** in `context` and in step fields. Not in `data:` (rows, files, query `params`), `tags`, ids or
  `parallelRows`, where validation refuses them.
- **The same place gives the same value.** Each value comes from HMAC-SHA256 of the run's seed and its place: the
  flow id, the data row, and the field (`context.msisdn`, or the step id, the field path and which `${...}` in the
  text). So:
  - retries of a step get the same values (the attempt is not part of the place);
  - each data row gets its own values; parallel rows and flows never share them by accident;
  - Temporal activities can work values out again from the seed, which the workflow receives at the start;
  - a value used in several steps is generated once in `context` (`context: { msisdn: "${gen.msisdn}" }`) and read
    as `${msisdn}`. Writing `${gen.msisdn}` in two steps gives two different numbers.
- **The seed.** Every run gets a random seed (16 hexadecimal characters) unless one is given: `cw run --seed`,
  and `seed` in `POST /v1/projects/:projectId/runs`. Schedules and pull request checks always get a new seed, so
  each night's run uses fresh values. The seed is in the run's result (`seed` in the JSON report and run summary, a
  property in JUnit), and the studio's **Run again with the same values** passes it on. Generated values are ordinary values: shown in output and evidence, never masked.
- Values are random, not unique: `gen.digits(4)` can repeat across runs. The guide recommends 8 or more digits, or
  `gen.uuid`, where duplicates matter.

### 2. Data sets stored per project: `data: { set: <name> }`

- A **data set** is a named list of rows kept in the control plane, per project: the same shape as a dataset file
  (columns of text, numbers and booleans; `_label` names a row). Uploaded as CSV, YAML or JSON, stored as JSON rows,
  at most 10,000 rows and 1 MB.
- **API:** `GET /v1/projects/:projectId/data-sets` (names, row counts, columns), `GET`, `PUT` and `DELETE
  .../data-sets/:name`. Reading needs Viewer, changing needs Author; changes are audited. Names are lower-case
  letters, digits, `-` and `_`.
- **No secret values.** As with environments, a value under a column whose name looks secret (`password`, `pin`,
  `token`, ...) is refused, with a message saying how to reference a secret instead. A cell may hold a secret
  **reference**, `secret:<name>`: the run resolves it from the secret provider, adds the name to the run's secret
  names, and masks the value everywhere. An agent's PIN lives in the vault; the data set holds `secret:agent_07_pin`.
- `data: { set: customers }` runs the flow once per row, like a file. The rows are copied into the run when it
  starts, and the run records the data set's name and a hash of its content, so changing the data set later never
  changes a past run's record.
- **`cw run`** has no control plane. It reads `<name>.csv`, `.yaml`, `.yml` or `.json` from a local folder,
  `--data-sets <folder>` (default `data-sets` in the current folder), and validation warns when the file is not
  there. Secret references resolve from `CW_SECRET_<NAME>`.

### 3. Account pools with leases: `data: { pool: <name>, take: <n> }`

- A **pool** is a data set whose rows are leased instead of shared. Any data set can be used as a pool; the flow
  decides. `data: { pool: agents }` leases one row (`take`, 1 to 16, default 1) and runs the flow once per leased
  row, reading it as `${data.*}` like any row. Secret references work as in data sets.
- **A leased row belongs to one flow run at a time.** No other run, and no other parallel flow or row of the same
  run, can lease it until it is released. A row's identity is its `_key` column, or its position when there is
  none.
- **Leases** are rows in a Postgres table (project, pool, row key, run, flow, data row, leased at, expires at),
  taken with `SELECT ... FOR UPDATE SKIP LOCKED` so two API instances or workers never take the same row. A lease
  lasts 5 minutes and is renewed every minute while the flow runs (Temporal activity heartbeats and the in-process
  runner alike). It is released when the flow ends, after its teardown steps; if the run crashes, it expires.
  *As built (11.4b):* there is one lease row per held pool row, not one row per pool row to lock, so instead of
  `SKIP LOCKED` the table's unique constraint on project, pool and row key makes a lease exclusive: a run takes a
  row with `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at < now()`, which inserts a lease or takes over an
  expired one in one statement, and returns nothing when the row is held. The guarantee is the same.
  *As built (11.4c):* in Temporal the lease is taken by an activity and stored on the flow run in the same
  transaction, so a retried activity gets the lease it already took; the workflow renews it from a timer.
- **Waiting:** when no row is free, the flow waits for one, up to `wait` (default `10m`, at most `1h`), then fails
  with a plain message naming the pool and the runs holding its rows. In Temporal the wait is a durable timer that
  checks again every 15 seconds, so waiting holds no worker.
- The run's result lists the rows each flow leased (key and label), for the run page and reports.
- **`cw run`** leases within its own process (parallel rows and flows of that run never share a row). Separate
  `cw run` processes do not coordinate; the guide says to run shared pools through the API.
- The studio (11.5) shows each pool's rows, which run holds which row, and lets an Author release a lease by hand.

### What stays as it is

File, inline and query datasets keep working unchanged. `data:` keeps one source per flow: a flow that needs both
customer rows and an agent account leases the agent from a pool and generates or sets the customer values in
`context`.

## Consequences

- Flows can register new customers on every run without editing files, and a failure can be replayed exactly with
  its seed.
- Parallel runs and parallel flows can share a set of accounts safely; tests that used to fail at random on shared
  balances become reliable, at the cost of waiting when the pool is too small. Pool sizes become something teams
  plan.
- The expression language gains calls, limited to a fixed list with literal arguments. Validation knows each
  generator's arguments.
- The control plane gains two tables (data sets, leases), routes and audit actions; runs gain a seed and the data
  set hash; secret references in data add a lookup at run start.
- `cw run` and the API can differ for shared pools (the CLI coordinates only within one process). This is
  documented.

Build plan: 11.2 generators and the seed, 11.3 data sets, 11.4 pools and leases, 11.5 the studio pages.

## Alternatives considered

- **Faker-style libraries (`@faker-js/faker`) with free-form calls:** large, locale data we do not need, and calls
  with arbitrary arguments open the expression language toward running code. A small fixed list covers the cases
  in the processes we test (phone numbers, references, emails, amounts); more can be added one by one.
- **`Math.random` per evaluation:** values would change on retries and reruns, and Temporal replays would differ.
  Seeding by place makes every value reproducible.
- **One seeded random stream per run, consumed in order:** values would shift whenever a step is added or rows run
  in a different order (parallel rows). Hashing the place keeps values stable.
- **Data sets as files only (in Git):** works for `cw run`, but not for teams that keep flows in GitHub and want to
  change data without a pull request, or that run from the studio. Files stay supported; stored data sets are an
  addition.
- **Locks in Redis for pools:** Redis is in the stack, but runs, steps and schedules already live in Postgres, and
  `SKIP LOCKED` gives exclusive, crash-safe leases without a second store to keep in step.
- **A separate `reserve:` block beside `data:`**, so one flow could iterate a data set and lease an account: more
  flexible, but two sources of rows in one flow (and how they combine) is harder to explain. `context` with
  generators covers the customer side today; a `reserve:` block can be added later without breaking `data: { pool }`.
