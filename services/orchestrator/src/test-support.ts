/**
 * Test helpers for the orchestrator. Tests that use Postgres run when CW_TEST_PG_HOST is set; tests that use
 * Temporal also need CW_TEST_TEMPORAL=1 (CI sets both). Not used by the worker itself.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { sql } from 'kysely';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { createDatabase, migrateToLatest, type DatabaseSettings, type Db } from '@chainwright/store';
import { snapshotFlows } from '@chainwright/runs';

const env = process.env;
export const pgEnabled = Boolean(env['CW_TEST_PG_HOST']);
export const temporalEnabled = pgEnabled && env['CW_TEST_TEMPORAL'] === '1';
export const pgSkip = pgEnabled ? false : 'set CW_TEST_PG_HOST to run';
export const temporalSkip = temporalEnabled ? false : 'set CW_TEST_PG_HOST and CW_TEST_TEMPORAL=1 to run';

export const pgServer: DatabaseSettings = {
  host: env['CW_TEST_PG_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_PG_PORT'] ?? 5432),
  user: env['CW_TEST_PG_USER'] ?? 'postgres',
  password: env['CW_TEST_PG_PASSWORD'] ?? '',
  database: env['CW_TEST_PG_DATABASE'] ?? 'postgres',
};

export const EXAMPLE_FILE = 'examples/flows/public-api-smoke.flow.yaml';

/** The example flow's YAML; tests run from the repository root. */
export function exampleFlowSource(): Promise<string> {
  return readFile(resolve(process.cwd(), EXAMPLE_FILE), 'utf8');
}

export function flowFrom(source: string): Flow {
  const { flow, issues } = parseFlow(source);
  if (!flow) throw new Error(`Invalid test flow: ${JSON.stringify(issues)}`);
  return flow;
}

export interface FakeApi {
  baseUrl: string;
  /** Requests per path. */
  hits: Map<string, number>;
  /** Resolves when a request for the path first arrives. */
  reached(path: string): Promise<void>;
  /** Puts an SMS in the inbox served at /api/messages (shaped like Telco Sim's, without a token). */
  sendSms(to: string, text: string): void;
  close(): Promise<void>;
}

/**
 * A local stand-in for the public test API of examples/flows/public-api-smoke.flow.yaml, plus:
 * /fast (200), /hang (never answers), /slow-once (never answers the first time, then 200), /page (a web page
 * whose button changes its text), /whoami (echoes X-Token), /third-time/<key> (503 until the third request for
 * that key, then 200), and /api/messages (an SMS inbox like Telco Sim's).
 */
export async function startFakeApi(): Promise<FakeApi> {
  const hits = new Map<string, number>();
  const waiters = new Map<string, (() => void)[]>();
  const held: ServerResponse[] = [];
  const sms: { id: string; from: string; to: string; text: string; receivedAt: string }[] = [];
  const handle = (req: IncomingMessage, res: ServerResponse, body: string): void => {
    const url = new URL(req.url ?? '/', 'http://x');
    const n = (hits.get(url.pathname) ?? 0) + 1;
    hits.set(url.pathname, n);
    for (const w of waiters.get(url.pathname) ?? []) w();
    waiters.delete(url.pathname);
    const json = (status: number, payload: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    // The example flow's endpoints, shaped like dummyjson.com's.
    if (req.method === 'POST' && url.pathname === '/posts/add') return json(201, { id: 252, ...(JSON.parse(body || '{}') as object) });
    if (url.pathname === '/users/1') return json(200, { id: 1, email: 'emily.johnson@x.dummyjson.com' });
    if (url.pathname === '/posts/user/1') return json(200, { posts: [{ userId: 1, id: 15 }], total: 1 });
    if (url.pathname === '/fast') return json(200, { ok: true });
    // A one-level USSD menu over the CON/END callback (ADR 0044).
    if (req.method === 'POST' && url.pathname === '/ussd') {
      const text = new URLSearchParams(body).get('text') ?? '';
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(text === '' ? 'CON Menu\n1. Balance' : 'END Your balance is 4500');
      return;
    }
    if (url.pathname === '/api/messages') {
      const since = Date.parse(url.searchParams.get('since') ?? '1970-01-01T00:00:00Z');
      const messages = sms.filter((m) => m.to === url.searchParams.get('to') && Date.parse(m.receivedAt) >= since).reverse();
      return json(200, { now: new Date().toISOString(), messages });
    }
    if (url.pathname === '/whoami') return json(200, { token: req.headers['x-token'] });
    if (url.pathname === '/hang' || (url.pathname === '/slow-once' && n === 1)) {
      held.push(res);
      return;
    }
    if (url.pathname === '/slow-once') return json(200, { ok: true, attempt: n });
    if (url.pathname.startsWith('/third-time/')) return n >= 3 ? json(200, { ok: true, attempt: n }) : json(503, { attempt: n });
    if (url.pathname === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<!doctype html><title>Page</title><p id="state">Waiting</p>' +
          '<button onclick="document.getElementById(\'state\').textContent=\'Clicked\'">Press</button>',
      );
      return;
    }
    json(404, {});
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => handle(req, res, body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    sendSms: (to, text) => {
      sms.push({ id: `sms-${sms.length + 1}`, from: 'DemoMoney', to, text, receivedAt: new Date().toISOString() });
    },
    reached: (path) =>
      (hits.get(path) ?? 0) > 0
        ? Promise.resolve()
        : new Promise((r) => {
            waiters.set(path, [...(waiters.get(path) ?? []), r]);
          }),
    close: () =>
      new Promise((r) => {
        for (const res of held) res.destroy();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export interface TestDb {
  db: Db;
  settings: DatabaseSettings;
  close(): Promise<void>;
}

/** A fresh, migrated database, dropped by close(). */
export async function createTestDb(): Promise<TestDb> {
  const name = `cw_orch_test_${randomBytes(4).toString('hex')}`;
  const admin = createDatabase(pgServer);
  await sql`create database ${sql.id(name)}`.execute(admin);
  const settings = { ...pgServer, database: name };
  const db = createDatabase(settings);
  await migrateToLatest(db);
  return {
    db,
    settings,
    close: async () => {
      await db.destroy();
      await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin);
      await admin.destroy();
    },
  };
}

/** Stores a project, a queued run and its flow snapshots, as the API will; returns the run and flow run ids. */
export async function createTestRun(
  db: Db,
  flows: { file: string; flow: Flow }[],
  environment: { env?: Record<string, unknown>; web?: Record<string, unknown>; ussd?: Record<string, unknown>; sms?: Record<string, unknown>; mobile?: Record<string, unknown>; perf?: Record<string, unknown> } = {},
  secretNames: string[] = [],
): Promise<{ runId: string; runFlowIds: string[] }> {
  const slug = `p-${randomBytes(3).toString('hex')}`;
  const project = await db.insertInto('projects').values({ slug, name: slug, flows_path: 'flows' }).returning('id').executeTakeFirstOrThrow();
  const run = await db
    .insertInto('runs')
    .values({
      project_id: project.id,
      selection: JSON.stringify({}),
      trigger: 'test',
      created_by: 'test',
      environment_config: JSON.stringify(environment),
      secret_names: secretNames,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const runFlowIds = await snapshotFlows(
    db,
    run.id,
    flows.map((f, position) => ({ position, ...f })),
  );
  return { runId: run.id, runFlowIds };
}
