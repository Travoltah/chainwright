/**
 * `npm run demo:seed`: puts the end-to-end demo into a running Chainwright stack in one command.
 *
 * 1. Writes the demo's secret files in deploy/compose/secrets/ when they are missing (random values; the PIN is 1357).
 * 2. Starts Demo Money and Demo Jira with Docker Compose (profile "demo") and waits until they are healthy.
 *    `--no-start` skips this.
 * 3. Creates the "demo" project (tests folder demo/flows, inside the stack's examples folder) and its "stack"
 *    environment (examples/demo/env/stack.yaml) through Chainwright's API, or brings them up to date, and links
 *    the project to Demo Jira unless it is linked to another Jira site.
 *
 * Settings: CW_API_URL (default http://127.0.0.1:3000) and CW_TOKEN, an all-projects token with the Admin role or
 * higher. Without CW_TOKEN, CW_BOOTSTRAP_TOKEN is used, from the environment or deploy/compose/.env.
 * Run it from anywhere; paths are found from the repository root.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEMO_ENVIRONMENT, DEMO_JIRA_SITE, DEMO_PROJECT, SeedError, seedApi, writeMissingSecrets } from './seed.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const COMPOSE_DIR = `${REPO}deploy/compose`;
const ENV_FILE = `${COMPOSE_DIR}/.env`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function token(): string {
  if (process.env.CW_TOKEN) return process.env.CW_TOKEN;
  if (process.env.CW_BOOTSTRAP_TOKEN) return process.env.CW_BOOTSTRAP_TOKEN;
  if (existsSync(ENV_FILE)) {
    const line = readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).find((l) => l.startsWith('CW_BOOTSTRAP_TOKEN='));
    const value = line?.slice('CW_BOOTSTRAP_TOKEN='.length).trim().replace(/^"(.*)"$/, '$1');
    if (value) return value;
  }
  return fail('Set CW_TOKEN to an all-projects token with the Admin role or higher (or set CW_BOOTSTRAP_TOKEN in deploy/compose/.env).');
}

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--no-start');
if (unknown.length > 0) fail(`Unknown option(s): ${unknown.join(' ')}. The only option is --no-start.`);

const written = await writeMissingSecrets(`${COMPOSE_DIR}/secrets`).catch((e: unknown) =>
  fail(`Could not write the demo's secrets in deploy/compose/secrets/: ${(e as Error).message}`),
);
console.log(written.length > 0 ? `Wrote secrets: ${written.join(', ')} (in deploy/compose/secrets/)` : 'Secrets: all present, kept as they are');

if (!args.includes('--no-start')) {
  console.log('Starting Demo Money, Demo Jira and Telco Sim (docker compose --profile demo up -d --build --wait demo-money demo-jira telco-sim)...');
  const compose = spawnSync(
    'docker',
    ['compose', '-f', 'docker-compose.yml', ...(existsSync(ENV_FILE) ? ['--env-file', '.env'] : []), '--profile', 'demo', 'up', '-d', '--build', '--wait', 'demo-money', 'demo-jira', 'telco-sim'],
    { cwd: COMPOSE_DIR, stdio: 'inherit' },
  );
  if (compose.error || compose.status !== 0) {
    fail('Demo Money, Demo Jira or Telco Sim did not start. Check `docker compose --profile demo logs demo-money demo-jira telco-sim` in deploy/compose, or start them yourself and run again with --no-start.');
  }
}

try {
  const result = await seedApi({
    apiUrl: process.env.CW_API_URL ?? 'http://127.0.0.1:3000',
    token: token(),
    environmentFile: `${REPO}examples/demo/env/stack.yaml`,
  });
  console.log(`Project "${DEMO_PROJECT.slug}" ${result.project} (tests folder ${DEMO_PROJECT.flowsPath})`);
  console.log(`Environment "${DEMO_ENVIRONMENT}" ${result.environment}`);
  console.log(
    result.jira === 'linked'
      ? `Jira: failed runs are filed in Demo Jira (${DEMO_JIRA_SITE}); see them at http://127.0.0.1:8071`
      : 'Jira: the project is linked to another Jira site; that link was kept',
  );
  console.log('Done. Open the studio, pick the "Demo Money" project, and follow docs/guides/demo.md.');
} catch (e) {
  fail(e instanceof SeedError ? e.message : `Seeding failed: ${(e as Error).message}`);
}
