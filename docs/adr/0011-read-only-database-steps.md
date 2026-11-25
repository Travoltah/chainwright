# 0011: Database steps are read-only by default and use real parameters

- Status: Accepted
- Date: 2026-11-24

## Context

Database steps run against shared test environments, often with data other teams depend on. A badly
written check, or a value that changes a query's meaning, could alter or delete data. Passwords for these
databases are sensitive, and slow queries can hold locks.

## Decision

- Every query runs in its own transaction. Connections are read-only unless the environment file sets
  `readOnly: false`; read-only queries run in `BEGIN TRANSACTION READ ONLY` and end with `ROLLBACK`.
- `:name` placeholders are converted to driver parameters (`$1`), never pasted into the SQL text.
- The step timeout is applied as the transaction's `statement_timeout`, so the server cancels slow queries.
- Passwords come only from secrets (`passwordSecret`); a `password` key in an environment file is rejected.
- Drivers sit behind a `SqlDriver` interface; Postgres is first.

## Consequences

- A check cannot change data by accident, and injection through values is not possible.
- Steps that create or clean test data must name a connection with `readOnly: false`, which makes that choice visible.
- Read-only enforcement depends on the database; drivers for other engines must provide an equivalent
  (for example MySQL `START TRANSACTION READ ONLY`, SQL Server via a read-only login).

## Alternatives considered

- **Trust test authors:** simpler, but one mistake in a shared environment is costly.
- **Read-only database users only:** good practice and still recommended, but it is configured outside
  Chainwright and cannot be verified by it.
