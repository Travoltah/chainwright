import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import pg from 'pg';
import { migrationProvider } from './migrations/index.js';
import type { Database } from './types.js';

export type Db = Kysely<Database>;

/** Where Postgres is. Separate fields, never a connection URL with credentials in it. */
export interface DatabaseSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

/** Creates the connection pool. Nothing connects until the first query. */
export function createDatabase(settings: DatabaseSettings, options: { applicationName?: string; maxConnections?: number } = {}): Db {
  const pool = new pg.Pool({
    host: settings.host,
    port: settings.port,
    user: settings.user,
    password: settings.password,
    database: settings.database,
    max: options.maxConnections ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: options.applicationName ?? 'chainwright-api',
  });
  // An idle client losing its connection must not crash the process; the next query reconnects.
  pool.on('error', () => undefined);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/** Describes where the API connects, without the password, for messages. */
export function describeDatabase(settings: DatabaseSettings): string {
  return `${settings.user}@${settings.host}:${settings.port}/${settings.database}`;
}

/** Returns true when a trivial query succeeds within the timeout. */
export async function isDatabaseReachable(db: Db, timeoutMs = 2_000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const query = sql`select 1`
    .execute(db)
    .then(() => true)
    .catch(() => false);
  try {
    return await Promise.race([query, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class DatabaseStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseStartupError';
  }
}

/** Waits for Postgres to accept queries, for example while Compose is still starting it. */
export async function waitForDatabase(
  db: Db,
  settings: DatabaseSettings,
  options: { attempts?: number; delayMs?: number; service?: string } = {},
): Promise<void> {
  const attempts = options.attempts ?? 15;
  const delayMs = options.delayMs ?? 2_000;
  let lastError: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      await sql`select 1`.execute(db);
      return;
    } catch (err) {
      lastError = err;
      if (i < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new DatabaseStartupError(
    `The ${options.service ?? 'API'} cannot reach its database at ${describeDatabase(settings)} (${reason}). ` +
      'Check that Postgres is running and that CW_DB_HOST, CW_DB_PORT, CW_DB_USER, CW_DB_PASSWORD and CW_DB_NAME are right.',
  );
}

/** Applies every pending migration. Safe to call on every start and from several instances at once. */
export async function migrateToLatest(db: Db, service = 'API'): Promise<string[]> {
  const migrator = new Migrator({ db, provider: migrationProvider });
  const { error, results } = await migrator.migrateToLatest();
  const applied = (results ?? []).filter((r) => r.status === 'Success').map((r) => r.migrationName);
  if (error !== undefined) {
    const failed = (results ?? []).find((r) => r.status === 'Error')?.migrationName;
    const reason = error instanceof Error ? error.message : String(error);
    throw new DatabaseStartupError(
      `The database schema could not be updated${failed ? ` (migration ${failed})` : ''}: ${reason}. ` +
        `No partial change was kept. Fix the cause and start the ${service} again.`,
    );
  }
  return applied;
}
