/**
 * SQL Server driver for the Database channel (tested with SQL Server 2022).
 *
 * Every query runs in its own transaction, as with Postgres and MySQL. SQL Server has no read-only transactions, so a
 * read-only connection takes two steps: it accepts only statements that start with SELECT or WITH, and it always
 * rolls its transaction back, so even a write that slips through (a CTE that deletes, SELECT INTO) is undone. Use a
 * login with only read rights (db_datareader) for read-only connections all the same.
 *
 * Values are sent as parameters (@p1, @p2, ...). A query that sends more than one statement is refused and rolled
 * back. A query that runs past the step's timeout is cancelled on the server (the protocol's attention signal).
 */
import sql from 'mssql';
import { EngineError } from '../errors.js';
import type { DatabaseConfig, SqlDriver, SqlQueryOptions, SqlResult } from './db.js';

type MssqlError = Error & { code?: string; number?: number; originalError?: { message?: string; info?: { message?: string; number?: number } } };

const READ = /^(select|with)\b/i;

/** The statement with leading comments and whitespace removed, to see what kind it is. */
export function statementStart(text: string): string {
  let s = text;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, '').replace(/^--[^\n]*(\n|$)/, '').replace(/^\/\*[\s\S]*?\*\//, '');
    if (s === before) return s;
  }
}

/** True for a statement a read-only connection runs: SELECT, or WITH ... SELECT. */
export function isReadStatement(text: string): boolean {
  return READ.test(statementStart(text).replace(/^\(+\s*/, ''));
}

/** Decimal, numeric and money values become text with their scale, as Postgres and MySQL return them. */
function normalise(value: unknown, column: { type?: unknown; scale?: number } | undefined): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && column?.type && [sql.Decimal, sql.Numeric, sql.Money, sql.SmallMoney].includes(column.type as never)) {
    const scale = column.scale ?? (column.type === sql.Money || column.type === sql.SmallMoney ? 4 : 0);
    return value.toFixed(scale);
  }
  return value;
}

export function describeSqlServerError(e: unknown, config: DatabaseConfig, timedOut = false): string {
  const err = e as MssqlError;
  const where = `${config.host}:${config.port}/${config.database}`;
  const message = err.originalError?.info?.message ?? err.originalError?.message ?? err.message;
  const number = err.number ?? err.originalError?.info?.number;
  if (timedOut || err.code === 'ECANCEL' || err.code === 'ETIMEOUT') {
    if (err.code === 'ETIMEOUT' && /connect/i.test(message)) return `Could not connect to the database at ${where} (it did not answer in time). Check the host, port and that it is running`;
    return `The query took too long and was cancelled by the database (${message})`;
  }
  if (number === 4060 || /Cannot open database/i.test(message)) return `The database "${config.database}" does not exist at ${config.host}:${config.port}, or user "${config.user}" may not open it`;
  if (err.code === 'ELOGIN' || number === 18456) return `The database refused the login for user "${config.user}" at ${where}. Check the user and the password secret`;
  if (err.code === 'ESOCKET') return `Could not connect to the database at ${where} (${message}). Check the host, port and that it is running`;
  return message;
}

export function createSqlServerDriver(config: DatabaseConfig, password: string | undefined): SqlDriver {
  const pool = new sql.ConnectionPool({
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: password ?? '',
    pool: { max: config.maxConnections, min: 0, idleTimeoutMillis: 10_000 },
    connectionTimeout: 10_000,
    // The step's own timer cancels slow queries; this is only a backstop.
    requestTimeout: 0,
    options: {
      encrypt: config.ssl !== 'disable',
      trustServerCertificate: config.ssl === 'require',
      useUTC: true,
      appName: 'chainwright',
    },
  });
  // Errors on idle connections (e.g. the server restarted) must not crash the run.
  pool.on('error', () => undefined);
  let connecting: Promise<sql.ConnectionPool> | undefined;
  const connected = (): Promise<sql.ConnectionPool> => {
    connecting ??= pool.connect().catch((e: unknown) => {
      connecting = undefined;
      throw e;
    });
    return connecting;
  };

  return {
    async query(text: string, values: unknown[], opts: SqlQueryOptions): Promise<SqlResult> {
      if (opts.readOnly && !isReadStatement(text)) {
        throw new EngineError('SQL Server connections that are read-only run SELECT (or WITH ... SELECT) statements only. This connection is read-only; set readOnly: false on it to allow changes');
      }
      let transaction: sql.Transaction;
      try {
        transaction = new sql.Transaction(await connected());
        await transaction.begin();
      } catch (e) {
        throw new EngineError(describeSqlServerError(e, config));
      }
      const request = new sql.Request(transaction);
      values.forEach((v, i) => request.input(`p${i + 1}`, v as never));
      let timedOut = false;
      const cancel = (): void => request.cancel();
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, Math.max(1, Math.floor(opts.timeoutMs)));
      opts.signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await request.query(text);
        const sets = result.recordsets as unknown as unknown[];
        if (result.rowsAffected.length > 1 || sets.length > 1) {
          throw new EngineError('A database step runs one statement; this query sent several. Split them into their own steps');
        }
        if (opts.readOnly) await transaction.rollback();
        else await transaction.commit();
        const set = result.recordset as (Record<string, unknown>[] & { columns?: Record<string, { name: string; index: number; type?: unknown; scale?: number }> }) | undefined;
        if (set && set.columns) {
          const columns = Object.values(set.columns).sort((a, b) => a.index - b.index);
          const rows = set.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, normalise(v, set.columns?.[k])])));
          return { rows, columns: columns.map((c) => c.name), rowCount: rows.length };
        }
        return { rows: [], columns: [], rowCount: result.rowsAffected[0] ?? 0 };
      } catch (e) {
        try {
          await transaction.rollback();
        } catch {
          // The transaction ended with the error (for example after a cancel).
        }
        if (e instanceof EngineError) throw e;
        throw new EngineError(describeSqlServerError(e, config, timedOut));
      } finally {
        clearTimeout(timer);
        opts.signal.removeEventListener('abort', cancel);
      }
    },
    async close(): Promise<void> {
      await pool.close().catch(() => undefined);
    },
  };
}
