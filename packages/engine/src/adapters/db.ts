/**
 * The Database channel. Runs one SQL statement on a named connection and returns
 * { rows, rowCount, columns, durationMs }. Behaviour is documented in docs/guides/databases.md.
 */
import { z } from 'zod';
import { compileNamedParams, type PlaceholderStyle, type Step } from '@chainwright/flow-schema';
import { EngineError } from '../errors.js';
import type { AdapterContext, ChannelAdapter, Evidence, StepOutput } from './types.js';

/** The database engines the Database channel can talk to. */
export const SQL_DRIVERS = ['postgres', 'mysql', 'sqlserver', 'oracle'] as const;
export type SqlDriverName = (typeof SQL_DRIVERS)[number];
const DEFAULT_PORTS: Record<SqlDriverName, number> = { postgres: 5432, mysql: 3306, sqlserver: 1433, oracle: 1521 };
const PLACEHOLDERS: Record<SqlDriverName, PlaceholderStyle> = { postgres: 'numbered', mysql: 'question', sqlserver: 'at', oracle: 'colon' };

const DatabaseFields = z.strictObject({
  driver: z.enum(SQL_DRIVERS, { message: `driver is one of ${SQL_DRIVERS.join(', ')}` }).default('postgres'),
  host: z.string().min(1),
  /** Default: 5432 for Postgres, 3306 for MySQL, 1433 for SQL Server, 1521 for Oracle. */
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().min(1),
  user: z.string().min(1),
  /** Name of the secret that holds the password, e.g. core_db_password -> CW_SECRET_CORE_DB_PASSWORD. */
  passwordSecret: z
    .string()
    .regex(/^[a-z0-9_]+$/, 'passwordSecret is a secret name in lowercase letters, digits and underscores')
    .optional(),
  /** Queries run in read-only transactions unless this is false. */
  readOnly: z.boolean().default(true),
  /** disable: no TLS. require: TLS without certificate checks. verify-full: TLS with certificate checks. */
  ssl: z.enum(['disable', 'require', 'verify-full']).default('disable'),
  maxConnections: z.number().int().min(1).max(20).default(4),
});

export const DatabaseConfigSchema = DatabaseFields.transform((c) => ({ ...c, port: c.port ?? DEFAULT_PORTS[c.driver] }));

export type DatabaseConfig = z.output<typeof DatabaseConfigSchema>;

/** Validates the `databases:` section of an environment file. */
export function parseDatabases(raw: unknown): Record<string, DatabaseConfig> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineError('databases: must be a map of connection names to settings');
  }
  const out: Record<string, DatabaseConfig> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value && typeof value === 'object' && 'password' in value) {
      throw new EngineError(
        `databases.${name}: do not put the password in the file. Store it as a secret and set passwordSecret to its name`,
      );
    }
    const parsed = DatabaseConfigSchema.safeParse(value);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first?.path.length ? `.${first.path.map(String).join('.')}` : '';
      throw new EngineError(`databases.${name}${where}: ${first?.message ?? 'invalid settings'}`);
    }
    out[name] = parsed.data;
  }
  return out;
}

export interface SqlResult {
  rows: Record<string, unknown>[];
  columns: string[];
  rowCount: number;
}

export interface SqlQueryOptions {
  readOnly: boolean;
  timeoutMs: number;
  signal: AbortSignal;
}

/** One database engine (Postgres, MySQL, SQL Server or Oracle). Drivers enforce read-only mode and the statement timeout. */
export interface SqlDriver {
  query(text: string, values: unknown[], options: SqlQueryOptions): Promise<SqlResult>;
  close(): Promise<void>;
}

export type SqlDriverFactory = (config: DatabaseConfig, password: string | undefined) => SqlDriver | Promise<SqlDriver>;

const MAX_EVIDENCE_ROWS = 50;

export class DbAdapter implements ChannelAdapter {
  readonly channel = 'db' as const;
  private readonly drivers = new Map<string, Promise<SqlDriver>>();

  constructor(
    private readonly databases: Record<string, DatabaseConfig>,
    private readonly secrets: Record<string, string>,
    private readonly factory: SqlDriverFactory,
  ) {}

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'db' || !step.query) throw new EngineError('The Database channel needs a query');
    const name = step.connection ?? 'default';
    const config = this.databases[name];
    if (!config) {
      const known = Object.keys(this.databases);
      throw new EngineError(
        `No database connection named "${name}". Add it under databases: in the environment file` +
          (known.length ? ` (known: ${known.join(', ')})` : ''),
      );
    }

    const { text, names } = compileNamedParams(step.query, PLACEHOLDERS[config.driver]);
    const params = step.params ?? {};
    const values = names.map((n) => {
      if (!Object.hasOwn(params, n)) throw new EngineError(`The query uses :${n} but params has no "${n}"`);
      return params[n];
    });

    const driver = await this.driverFor(name, config);
    const started = performance.now();
    const result = await driver.query(text, values, {
      readOnly: config.readOnly,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });
    const durationMs = Math.round(performance.now() - started);

    const evidence: Evidence[] = [
      {
        kind: 'query',
        label: `${name} (${config.readOnly ? 'read-only' : 'read-write'})`,
        content: [step.query.trim(), ...(names.length ? ['', 'Parameters:'] : []), ...[...new Set(names)].map((n) => `  ${n} = ${JSON.stringify(params[n])}`)].join('\n'),
      },
      {
        kind: 'response',
        label: `${result.rowCount} row(s) in ${durationMs} ms`,
        content: formatTable(result),
      },
    ];

    return {
      data: { rows: result.rows, rowCount: result.rowCount, columns: result.columns, durationMs },
      text: JSON.stringify(result.rows),
      evidence,
    };
  }

  async close(): Promise<void> {
    const drivers = [...this.drivers.values()];
    this.drivers.clear();
    await Promise.allSettled(drivers.map(async (d) => (await d).close()));
  }

  private driverFor(name: string, config: DatabaseConfig): Promise<SqlDriver> {
    let driver = this.drivers.get(name);
    if (!driver) {
      let password: string | undefined;
      if (config.passwordSecret) {
        password = this.secrets[config.passwordSecret];
        if (password === undefined) {
          throw new EngineError(
            `Database connection "${name}" needs the secret "${config.passwordSecret}". Set CW_SECRET_${config.passwordSecret.toUpperCase()}`,
          );
        }
      }
      driver = Promise.resolve(this.factory(config, password));
      this.drivers.set(name, driver);
      driver.catch(() => this.drivers.delete(name));
    }
    return driver;
  }
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Plain-text table of the first rows, for evidence. */
export function formatTable(result: SqlResult): string {
  if (result.columns.length === 0) return `${result.rowCount} row(s) affected`;
  const shown = result.rows.slice(0, MAX_EVIDENCE_ROWS);
  const lines = [result.columns.join(' | '), ...shown.map((r) => result.columns.map((c) => cell(r[c])).join(' | '))];
  if (result.rows.length > shown.length) lines.push(`… ${result.rows.length - shown.length} more row(s)`);
  return lines.join('\n');
}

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

/**
 * True for a statement a read-only connection runs: SELECT, or WITH ... SELECT. Used by drivers whose read-only
 * transactions do not stop every write (SQL Server has none; Oracle commits DDL on its own).
 */
export function isReadStatement(text: string): boolean {
  return READ.test(statementStart(text).replace(/^\(+\s*/, ''));
}
