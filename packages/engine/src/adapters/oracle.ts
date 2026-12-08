/**
 * Oracle driver for the Database channel (node-oracledb in thin mode: plain JavaScript, no Oracle Client libraries).
 * Tested with Oracle Database 23ai Free. `database` is the service name, for example FREEPDB1 or ORCLPDB1.
 *
 * Every query runs in its own transaction. A read-only connection runs only statements that start with SELECT or WITH
 * and always rolls back. It does not use SET TRANSACTION READ ONLY: such a transaction cannot read a table created
 * moments before (ORA-01466), which test setup steps often do, and Oracle commits DDL on its own anyway. Values are sent as binds (:p1, :p2, ...). A query that runs past the step's timeout is cancelled on
 * the server (the connection's call timeout sends a break), and that connection is closed.
 *
 * Oracle names unquoted columns in capitals, so `SELECT balance` gives `rows[0].BALANCE`; alias with double quotes
 * (`SELECT balance AS "balance"`) to choose the name. Numbers with decimal places come back as text with their scale,
 * whole numbers as numbers when they fit, dates as ISO text in UTC.
 */
import oracledb from 'oracledb';
import { EngineError } from '../errors.js';
import { isReadStatement, type DatabaseConfig, type SqlDriver, type SqlQueryOptions, type SqlResult } from './db.js';

type OracleError = Error & { code?: string; errorNum?: number };

/** A NUMBER read as text: with its scale when it has decimal places, else a number when it is a safe integer. */
export function oracleNumber(text: string | null, scale: number | undefined): string | number | null {
  if (text === null) return null;
  let t = text.trim();
  if (t.startsWith('.')) t = `0${t}`;
  if (t.startsWith('-.')) t = `-0${t.slice(1)}`;
  if (scale !== undefined && scale > 0 && scale !== -127) {
    const [whole, part = ''] = t.split('.');
    return `${whole}.${part.padEnd(scale, '0')}`;
  }
  if (/^-?\d+$/.test(t)) {
    const n = Number(t);
    if (Number.isSafeInteger(n)) return n;
  }
  return t;
}

/** DATE and TIMESTAMP have no time zone; the driver builds them in local time, so read their clock as UTC. */
function utcClock(d: Date | null): string | null {
  if (!d) return null;
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds())).toISOString();
}

const fetchTypeHandler = (meta: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined => {
  if (meta.dbType === oracledb.DB_TYPE_NUMBER) {
    const scale = meta.scale;
    return { type: oracledb.STRING, converter: (v: unknown) => oracleNumber(v as string | null, scale) };
  }
  if (meta.dbType === oracledb.DB_TYPE_DATE || meta.dbType === oracledb.DB_TYPE_TIMESTAMP) return { converter: (v: unknown) => utcClock(v as Date | null) };
  if (meta.dbType === oracledb.DB_TYPE_TIMESTAMP_TZ || meta.dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ) return { converter: (v: unknown) => (v as Date | null)?.toISOString() ?? null };
  return undefined;
};

/** A trailing semicolon ends a statement in SQL*Plus, but Oracle refuses it in a query; PL/SQL blocks keep theirs. */
export function oracleStatement(text: string): string {
  const t = text.trim();
  if (/^(begin|declare)\b/i.test(t)) return t;
  return t.replace(/;\s*$/, '');
}

export function describeOracleError(e: unknown, config: DatabaseConfig, timedOut = false): string {
  const err = e as OracleError;
  const where = `${config.host}:${config.port}/${config.database}`;
  const message = err.message;
  if (timedOut || /NJS-123|DPI-1067|ORA-01013|call timeout/i.test(message)) return `The query took too long and was cancelled by the database (${message.split('\n')[0]})`;
  if (/ORA-01017/.test(message)) return `The database refused the login for user "${config.user}" at ${where}. Check the user and the password secret`;
  if (/ORA-12514|ORA-12505|NJS-518/.test(message)) return `The database service "${config.database}" is not known at ${config.host}:${config.port}. Set database to the service name, such as FREEPDB1`;
  if (/ORA-01456/.test(message)) return `${message}. This connection is read-only; set readOnly: false on it to allow changes`;
  if (/NJS-50[0-9]|NJS-51[0-9]|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH/.test(`${message} ${err.code ?? ''}`)) {
    return `Could not connect to the database at ${where} (${message.split('\n')[0]}). Check the host, port and that it is running`;
  }
  if (/ORA-00933|ORA-00911/.test(message) && /;/.test(message + '')) return `${message}. A database step runs one statement; split the others into their own steps`;
  return message;
}

export function createOracleDriver(config: DatabaseConfig, password: string | undefined): SqlDriver {
  const protocol = config.ssl === 'disable' ? '' : 'tcps://';
  const connectString = `${protocol}${config.host}:${config.port}/${config.database}`;
  let pool: Promise<oracledb.Pool> | undefined;
  const pooled = (): Promise<oracledb.Pool> => {
    pool ??= oracledb
      .createPool({ user: config.user, password: password ?? '', connectString, poolMin: 0, poolMax: config.maxConnections, poolIncrement: 1, poolTimeout: 10, connectTimeout: 10 })
      .catch((e: unknown) => {
        pool = undefined;
        throw e;
      });
    return pool;
  };

  return {
    async query(text: string, values: unknown[], opts: SqlQueryOptions): Promise<SqlResult> {
      if (opts.readOnly && !isReadStatement(text)) {
        throw new EngineError('Oracle connections that are read-only run SELECT (or WITH ... SELECT) statements only. This connection is read-only; set readOnly: false on it to allow changes');
      }
      let conn: oracledb.Connection;
      try {
        conn = await (await pooled()).getConnection();
      } catch (e) {
        throw new EngineError(describeOracleError(e, config));
      }
      let drop = false;
      let timedOut = false;
      const started = Date.now();
      const timeoutMs = Math.max(1, Math.floor(opts.timeoutMs));
      const stop = (): void => {
        drop = true;
        void conn.break().catch(() => undefined);
      };
      opts.signal.addEventListener('abort', stop, { once: true });
      try {
        conn.callTimeout = timeoutMs;
        const binds = Object.fromEntries(values.map((v, i) => [`p${i + 1}`, v as oracledb.BindParameter['val']]));
        const result = await conn.execute<Record<string, unknown>>(oracleStatement(text), binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: false, fetchTypeHandler });
        if (opts.readOnly) await conn.rollback();
        else await conn.commit();
        if (result.metaData) {
          const rows = result.rows ?? [];
          return { rows, columns: result.metaData.map((m) => m.name), rowCount: rows.length };
        }
        return { rows: [], columns: [], rowCount: result.rowsAffected ?? 0 };
      } catch (e) {
        timedOut = Date.now() - started >= timeoutMs - 5 && /NJS-123|DPI-1067|ORA-01013|call timeout/i.test((e as Error).message);
        if (timedOut) drop = true;
        if (!drop) {
          try {
            await conn.rollback();
          } catch {
            drop = true;
          }
        }
        throw new EngineError(describeOracleError(e, config, timedOut));
      } finally {
        opts.signal.removeEventListener('abort', stop);
        await conn.close({ drop: drop || opts.signal.aborted }).catch(() => undefined);
      }
    },
    async close(): Promise<void> {
      const p = pool;
      pool = undefined;
      if (p) await (await p).close(0).catch(() => undefined);
    },
  };
}
