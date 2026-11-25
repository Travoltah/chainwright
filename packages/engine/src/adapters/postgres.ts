/**
 * Postgres driver for the Database channel.
 *
 * Every query runs in its own transaction:
 *   BEGIN [READ ONLY]; SET LOCAL statement_timeout; <query>; ROLLBACK (read-only) or COMMIT
 * so read-only connections cannot change data and slow queries are cancelled by the server.
 * The extended query protocol allows one statement per query, which blocks piggy-backed statements.
 */
import pg from 'pg';
import { EngineError } from '../errors.js';
import type { DatabaseConfig, SqlDriver, SqlQueryOptions, SqlResult } from './db.js';

type PgError = Error & { code?: string; detail?: string; hint?: string };

function sslOption(mode: DatabaseConfig['ssl']): pg.PoolConfig['ssl'] {
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  return false;
}

/** Dates become ISO text so comparisons and reports are stable. */
function normalise(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

export function describePgError(e: unknown, config: DatabaseConfig): string {
  const err = e as PgError;
  const where = `${config.host}:${config.port}/${config.database}`;
  switch (err.code) {
    case '25006':
      return `${err.message}. This connection is read-only; set readOnly: false on it to allow changes`;
    case '57014':
      return `The query took too long and was cancelled by the database (${err.message})`;
    case '28P01':
    case '28000':
      return `The database refused the login for user "${config.user}" at ${where}. Check the user and the password secret`;
    case '3D000':
      return `The database "${config.database}" does not exist at ${config.host}:${config.port}`;
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
      return `Could not connect to the database at ${where} (${err.code}). Check the host, port and that it is running`;
    default: {
      const extra = [err.detail, err.hint].filter(Boolean).join(' ');
      return extra ? `${err.message}. ${extra}` : err.message;
    }
  }
}

export function createPostgresDriver(config: DatabaseConfig, password: string | undefined): SqlDriver {
  const pool = new pg.Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password,
    ssl: sslOption(config.ssl),
    max: config.maxConnections,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
    application_name: 'chainwright',
  });
  // Errors on idle connections (e.g. the server restarted) must not crash the run.
  pool.on('error', () => undefined);

  return {
    async query(text: string, values: unknown[], options: SqlQueryOptions): Promise<SqlResult> {
      let client: pg.PoolClient;
      try {
        client = await pool.connect();
      } catch (e) {
        throw new EngineError(describePgError(e, config));
      }
      let destroy = false;
      try {
        await client.query(options.readOnly ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
        const timeout = Math.max(1, Math.floor(options.timeoutMs));
        await client.query(`SET LOCAL statement_timeout = ${timeout}`);
        const res = await client.query({ text, values });
        await client.query(options.readOnly ? 'ROLLBACK' : 'COMMIT');
        const columns = (res.fields ?? []).map((f) => f.name);
        const rows = (res.rows ?? []).map((row: Record<string, unknown>) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, normalise(v)])),
        );
        return { rows, columns, rowCount: res.rowCount ?? rows.length };
      } catch (e) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroy = true;
        }
        throw new EngineError(describePgError(e, config));
      } finally {
        client.release(destroy || options.signal.aborted ? true : undefined);
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}
