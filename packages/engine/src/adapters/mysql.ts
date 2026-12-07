/**
 * MySQL driver for the Database channel (tested with MySQL 8.4; MariaDB speaks the same protocol).
 *
 * Every query runs in its own transaction, as with Postgres:
 *   START TRANSACTION [READ ONLY]; <query>; ROLLBACK (read-only) or COMMIT
 * so read-only connections cannot change data. Queries are real prepared statements (values travel separately from
 * the SQL), which also allows one statement per query. A query that runs past the step's timeout is cancelled on the
 * server with KILL QUERY from a second connection, and its connection is closed.
 */
import mysql from 'mysql2/promise';
import { EngineError } from '../errors.js';
import type { DatabaseConfig, SqlDriver, SqlQueryOptions, SqlResult } from './db.js';

type MysqlError = Error & { code?: string; errno?: number; sqlMessage?: string };

function sslOption(mode: DatabaseConfig['ssl']): mysql.PoolOptions['ssl'] {
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  return undefined;
}

/** Dates become ISO text, as with Postgres, so comparisons and reports are stable. */
function normalise(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

export function describeMysqlError(e: unknown, config: DatabaseConfig, timedOut = false): string {
  const err = e as MysqlError;
  const where = `${config.host}:${config.port}/${config.database}`;
  const message = err.sqlMessage ?? err.message;
  if (timedOut || err.code === 'ER_QUERY_TIMEOUT') return `The query took too long and was cancelled by the database (${message})`;
  switch (err.code) {
    case 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION':
      return `${message}. This connection is read-only; set readOnly: false on it to allow changes`;
    case 'ER_ACCESS_DENIED_ERROR':
    case 'ER_DBACCESS_DENIED_ERROR':
      return `The database refused the login for user "${config.user}" at ${where}. Check the user and the password secret`;
    case 'ER_BAD_DB_ERROR':
      return `The database "${config.database}" does not exist at ${config.host}:${config.port}`;
    case 'ER_PARSE_ERROR':
      return /;\s*\S/.test(message) || /near ';/.test(message) ? `${message}. A database step runs one statement; split the others into their own steps` : message;
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
      return `Could not connect to the database at ${where} (${err.code}). Check the host, port and that it is running`;
    default:
      return message;
  }
}

export function createMysqlDriver(config: DatabaseConfig, password: string | undefined): SqlDriver {
  const options: mysql.PoolOptions = {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    connectionLimit: config.maxConnections,
    connectTimeout: 10_000,
    idleTimeout: 10_000,
    // Read DATETIME and TIMESTAMP as UTC; big integers and decimals as text, as Postgres returns them.
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
  };
  if (password !== undefined) options.password = password;
  const ssl = sslOption(config.ssl);
  if (ssl) options.ssl = ssl;
  const pool = mysql.createPool(options);
  // Errors on idle connections (e.g. the server restarted) must not crash the run.
  pool.on('connection', (c) => c.on('error', () => undefined));

  return {
    async query(text: string, values: unknown[], opts: SqlQueryOptions): Promise<SqlResult> {
      let conn: mysql.PoolConnection;
      try {
        conn = await pool.getConnection();
      } catch (e) {
        throw new EngineError(describeMysqlError(e, config));
      }
      let destroy = false;
      let timedOut = false;
      const kill = (): void => {
        destroy = true;
        void pool.query(`KILL QUERY ${Number(conn.threadId)}`).catch(() => undefined);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, Math.max(1, Math.floor(opts.timeoutMs)));
      opts.signal.addEventListener('abort', kill, { once: true });
      try {
        await conn.query(opts.readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
        const [result, fields] = await conn.execute(text, values as never[]);
        await conn.query(opts.readOnly ? 'ROLLBACK' : 'COMMIT');
        if (Array.isArray(result)) {
          const rows = (result as Record<string, unknown>[]).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, normalise(v)])));
          return { rows, columns: (fields ?? []).map((f) => f.name), rowCount: rows.length };
        }
        return { rows: [], columns: [], rowCount: (result as mysql.ResultSetHeader).affectedRows ?? 0 };
      } catch (e) {
        if (!destroy) {
          try {
            await conn.query('ROLLBACK');
          } catch {
            destroy = true;
          }
        }
        throw new EngineError(describeMysqlError(e, config, timedOut));
      } finally {
        clearTimeout(timer);
        opts.signal.removeEventListener('abort', kill);
        if (destroy || opts.signal.aborted) conn.destroy();
        else conn.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}
