# Database steps

Database steps (`channel: db`) run one SQL statement and let later steps check or reuse the result.
They are how a flow confirms what really happened in the system, for example that a wallet balance went
down by the amount plus the fee. Postgres, MySQL, SQL Server and Oracle are supported (MariaDB speaks MySQL's
protocol but is not tested yet).

## 1. Describe the connection

Connections live in the environment file (`--env-file`), under `databases:`, so the same flow runs
against dev, QA and staging databases.

```yaml
# env/staging.yaml
env:
  coreApi: https://core.staging.example.com

databases:
  default:                         # used when a step names no connection
    driver: postgres               # optional: postgres (default), mysql, sqlserver or oracle
    host: core-db.staging.internal
    port: 5432                     # optional: 5432 postgres, 3306 mysql, 1433 sqlserver, 1521 oracle
    database: core
    user: qa_reader
    passwordSecret: core_db_password
    ssl: verify-full               # disable (default) | require | verify-full
  reporting:
    host: reports-db.staging.internal
    database: reports
    user: qa_writer
    passwordSecret: reports_db_password
    readOnly: false                # allow changes, e.g. for test-data setup
    maxConnections: 2              # optional, default 4, max 20
  shop:
    driver: mysql                  # MySQL 8
    host: shop-db.staging.internal
    database: shop
    user: qa_reader
    passwordSecret: shop_db_password
  ledger:
    driver: sqlserver              # tested with SQL Server 2022
    host: ledger-db.staging.internal
    database: ledger
    user: qa_reader                # a login with db_datareader only
    passwordSecret: ledger_db_password
    ssl: verify-full               # disable sends the login unencrypted; use require or verify-full
  billing:
    driver: oracle                 # tested with Oracle Database 23ai Free; thin mode, no Oracle Client needed
    host: billing-db.staging.internal
    database: BILLPDB1             # the service name
    user: qa_reader
    passwordSecret: billing_db_password
```

| Setting | Required | Meaning |
|---|---|---|
| `driver` | no | `postgres` (default), `mysql`, `sqlserver` or `oracle` |
| `host`, `database`, `user` | yes | Where to connect and as whom. For Oracle, `database` is the service name (such as `FREEPDB1`) |
| `port` | no | Default 5432 for Postgres, 3306 for MySQL, 1433 for SQL Server, 1521 for Oracle |
| `passwordSecret` | no | Name of the secret holding the password. `core_db_password` is read from `CW_SECRET_CORE_DB_PASSWORD` |
| `readOnly` | no | Default `true`: queries cannot change data |
| `ssl` | no | `disable`, `require` (TLS without certificate checks) or `verify-full` (TLS with certificate checks). Oracle connects with TLS (`tcps`) for both and always checks the certificate |
| `maxConnections` | no | Connections kept open per run, 1 to 20 |

Passwords are never written in the file. An environment file that contains `password:` is rejected with a
message that tells you to use `passwordSecret` instead.

## 2. Write the step

```yaml
- id: before
  name: Note the customer's wallet balance
  channel: db
  query: SELECT balance FROM wallets WHERE msisdn = :msisdn
  params: { msisdn: "${data.msisdn}" }
  extract: { balance: "rows[0].balance" }
  assert:
    rowCount: 1
```

- `query`: one SQL statement. Use `:name` placeholders for values.
- `params`: a value for every placeholder. Values can use `${...}`.
- `connection`: the connection name; omit it to use `default`.

### Parameters are never pasted into SQL

`:msisdn` becomes a real query parameter (`$1` for Postgres, `?` in a prepared statement for MySQL, `@p1` for SQL
Server, `:p1` for Oracle), so values cannot change the meaning of the query. A name can be used more than once. The scanner ignores
`::` casts (`:total::int` works), quoted text (`':not_a_param'`, `` `odd:column` ``, and `[odd:column]` for SQL
Server), comments and dollar-quoted text. In MySQL
text, write a quote inside quotes by doubling it (`'it''s'`), not with a backslash, so the scanner reads it the
same way MySQL does.

Validation fails when a query uses a `:name` that has no entry in `params`.

## 3. Check and reuse the result

A database step's output is:

| Field | Meaning |
|---|---|
| `rows` | List of rows; each row is a map of column name to value |
| `rowCount` | Rows returned, or rows changed for `INSERT`, `UPDATE` and `DELETE` |
| `columns` | Column names, in order |
| `durationMs` | Time the query took |

Read values with paths such as `rows[0].balance`. Every driver returns decimal, money and big integer values as
text (`"12450.00"`), which compare as numbers in assertions and arithmetic. Dates and timestamps become ISO 8601
text in UTC (`"2026-01-02T03:04:05.000Z"`); MySQL `DATETIME` and SQL Server `datetime2` values are read as UTC.
SQL Server decimals arrive as numbers before they become text, so values with more than 15 significant digits
lose precision.

**Oracle names unquoted columns in capitals**: `SELECT balance` gives `rows[0].BALANCE`. To choose the name, alias
it in double quotes: `SELECT balance AS "balance"`. Oracle `NUMBER` columns with decimal places come back as text
with their scale (`"12450.00"`), whole numbers as numbers (as text when too big for one), and `DATE` and `TIMESTAMP`
values as ISO text in UTC. A trailing `;` on a statement is dropped; `BEGIN ... END;` blocks keep theirs and run on
writable connections.

```yaml
- id: verify_db
  name: Check the wallet balance went down by the amount plus the fee
  channel: db
  query: SELECT balance FROM wallets WHERE msisdn = :msisdn
  params: { msisdn: "${data.msisdn}" }
  assert:
    rows[0].balance: "${before.balance - amount - fee}"
```

## Safety

- **Read-only by default.** Each query runs in its own transaction: `BEGIN TRANSACTION READ ONLY` (MySQL:
  `START TRANSACTION READ ONLY`), the query, then `ROLLBACK`. Writes fail with "This connection is read-only; set
  readOnly: false on it to allow changes". Writable connections commit after each query. Use a database user with
  only the rights the tests need. In MySQL, statements such as `CREATE TABLE` commit on their own, and a read-only
  transaction still allows writes to temporary tables. SQL Server has no read-only transactions: a read-only
  connection runs only statements that start with `SELECT` or `WITH`, and always rolls back, so a write hidden in
  one (`SELECT ... INTO`, a `WITH` that deletes) is undone. Give read-only connections a `db_datareader` login.
  Oracle works the same way (it commits `CREATE` and `DROP` on its own, and its read-only transactions cannot read a
  table created moments before); give read-only connections a user with only `SELECT` grants.
- **One statement per step.** Postgres rejects several statements in one parameterised query, MySQL runs each
  query as one prepared statement, and SQL Server refuses (and rolls back) a query that sent several.
- **Timeouts are enforced by the database.** The step's timeout (default 30 s) cancels a slow query on the server,
  not just in Chainwright: Postgres through the transaction's `statement_timeout`, MySQL with `KILL QUERY` from a
  second connection, SQL Server with the protocol's cancel signal, Oracle with a call timeout that breaks the call
  on the server.
- **Evidence.** Each step records the query, its parameters and the first 50 result rows. Secret values are
  masked as `••••`.

## Datasets from a query

A flow can also read its data rows from a database: `data: { connection, query, params }` runs a `SELECT` once,
when the run starts, and runs the flow once per result row. See
[Test data](test-data.md#1-choose-where-the-rows-live).

## Try it locally

```bash
cp deploy/compose/.env.example deploy/compose/.env       # set POSTGRES_PASSWORD
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d postgres
export CW_SECRET_POSTGRES_PASSWORD=<the POSTGRES_PASSWORD you set>
node apps/cli/dist/bin.js run examples/flows/postgres-smoke.flow.yaml --env-file examples/env/local.yaml
```

## Common messages

| Message | What to do |
|---|---|
| `No database connection named "x"` | Add `x` under `databases:` in the environment file, or fix the step's `connection` |
| `needs the secret "core_db_password". Set CW_SECRET_CORE_DB_PASSWORD` | Set that environment variable |
| `Could not connect to the database at host:port/db` | Check host, port, network access and that the database is running |
| `The database refused the login for user ...` | Check the user and the password secret |
| `... read-only transaction. This connection is read-only` | Use a connection with `readOnly: false` for steps that change data |
| `The query took too long and was cancelled` | Raise the step's `timeout` or speed up the query |
