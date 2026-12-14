/**
 * Starts Demo Money. Settings come from environment variables:
 *
 * - `DEMO_MONEY_API_TOKEN` (required): the bearer token for `/api/*`.
 * - `DEMO_MONEY_AGENT_PASSWORD` (required): the agent portal password.
 * - `DEMO_MONEY_DB_HOST`, `DEMO_MONEY_DB_PORT` (5432), `DEMO_MONEY_DB_USER`, `DEMO_MONEY_DB_PASSWORD`,
 *   `DEMO_MONEY_DB_NAME` (`demo_money`): the Postgres server; without a host, data is kept in memory.
 * - `DEMO_MONEY_READER_PASSWORD`: when set, keeps a read-only login `demo_money_reader` for flows' database steps.
 * - `DEMO_MONEY_HOST` (127.0.0.1), `DEMO_MONEY_PORT` (8070), `DEMO_MONEY_FAULT` (`none` or `double-fee`).
 *
 * The token and passwords can also come from files, with `_FILE` names (`DEMO_MONEY_API_TOKEN_FILE`), so Compose
 * reads them from the same secrets folder the flows use.
 */
import { DemoMoney, FAULTS, type Fault } from './app.js';
import { PgStore } from './pg-store.js';
import { required as need, setting } from './settings.js';
import { MemoryStore, type DemoStore } from './store.js';

const required = (name: string): string => need(name, 'Demo Money', 'services/demo-money/src/main.ts');

const fault = (process.env.DEMO_MONEY_FAULT ?? 'none') as Fault;
if (!FAULTS.includes(fault)) {
  console.error(`DEMO_MONEY_FAULT is one of: ${FAULTS.join(', ')}.`);
  process.exit(1);
}

const dbHost = process.env.DEMO_MONEY_DB_HOST;
const readerPassword = setting('DEMO_MONEY_READER_PASSWORD');
const store: DemoStore = dbHost
  ? new PgStore({
      host: dbHost,
      port: Number(process.env.DEMO_MONEY_DB_PORT ?? 5432),
      user: required('DEMO_MONEY_DB_USER'),
      password: required('DEMO_MONEY_DB_PASSWORD'),
      database: process.env.DEMO_MONEY_DB_NAME ?? 'demo_money',
      ...(readerPassword ? { readerPassword } : {}),
    })
  : new MemoryStore();
await store.init();

const app = new DemoMoney({ store, apiToken: required('DEMO_MONEY_API_TOKEN'), agentPassword: required('DEMO_MONEY_AGENT_PASSWORD'), fault });
const host = process.env.DEMO_MONEY_HOST ?? '127.0.0.1';
const port = Number(process.env.DEMO_MONEY_PORT ?? 8070);
const server = app.server().listen(port, host, () => {
  console.log(`Demo Money listening on http://${host}:${port} (${dbHost ? `Postgres at ${dbHost}` : 'data in memory'}, fault: ${fault})`);
});

const stop = (): void => {
  server.close(() => void store.close().then(() => process.exit(0)));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
