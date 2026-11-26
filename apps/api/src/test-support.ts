/**
 * Helpers for tests that need a real Postgres. Tests that use them run when CW_TEST_PG_HOST is set
 * (CI sets it) and are skipped otherwise. Not used by the app itself.
 */
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { SecretProvider } from '@chainwright/engine';
import { createApp } from './app.js';
import type { ApiConfig } from './config.js';
import { createDatabase, migrateToLatest, type Db } from './db/database.js';

const env = process.env;

export const pgEnabled = Boolean(env['CW_TEST_PG_HOST']);
export const pgSkip = pgEnabled ? false : 'set CW_TEST_PG_HOST to run';

export const pgServer: ApiConfig['db'] = {
  host: env['CW_TEST_PG_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_PG_PORT'] ?? 5432),
  user: env['CW_TEST_PG_USER'] ?? 'postgres',
  password: env['CW_TEST_PG_PASSWORD'] ?? '',
  database: env['CW_TEST_PG_DATABASE'] ?? 'postgres',
};

export interface TestApi {
  db: Db;
  app: NestExpressApplication;
  base: string;
  /** Sends a request with an optional bearer token and JSON body; returns status, headers and parsed body. */
  call: (
    method: string,
    path: string,
    options?: { token?: string; body?: unknown },
  ) => Promise<{ status: number; headers: Headers; body: unknown }>;
  close: () => Promise<void>;
}

/** Creates a fresh, migrated database and an API listening on a free port. */
export async function startTestApi(
  options: { bootstrapToken?: string; flowsRoot?: string; secretsDir?: string; secretProvider?: SecretProvider } = {},
): Promise<TestApi> {
  const name = `cw_api_test_${randomBytes(4).toString('hex')}`;
  const admin = createDatabase(pgServer);
  await sql`create database ${sql.id(name)}`.execute(admin);
  const settings = { ...pgServer, database: name };
  const db = createDatabase(settings);
  await migrateToLatest(db);
  const config: ApiConfig = { port: 0, db: settings, flowsRoot: options.flowsRoot ?? process.cwd() };
  if (options.bootstrapToken !== undefined) config.bootstrapToken = options.bootstrapToken;
  if (options.secretsDir !== undefined) config.secretsDir = options.secretsDir;
  const app = await createApp(config, { db, logger: false, ...(options.secretProvider ? { secretProvider: options.secretProvider } : {}) });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  return {
    db,
    app,
    base,
    call: async (method, path, opts = {}) => {
      const headers: Record<string, string> = {};
      if (opts.token !== undefined) headers['authorization'] = `Bearer ${opts.token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const init: RequestInit = { method, headers };
      if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
      const res = await fetch(base + path, init);
      const text = await res.text();
      const json = res.headers.get('content-type')?.includes('json') ?? false;
      return { status: res.status, headers: res.headers, body: text === '' ? undefined : json ? JSON.parse(text) : text };
    },
    close: async () => {
      await app.close();
      await db.destroy();
      await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin);
      await admin.destroy();
    },
  };
}
