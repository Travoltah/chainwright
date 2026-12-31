import { stat } from 'node:fs/promises';
import { Client, Connection } from '@temporalio/client';
import { describeSecretSettings } from '@chainwright/runs';
import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase, DatabaseStartupError, describeDatabase, migrateToLatest, waitForDatabase } from './db/database.js';
import { markInterruptedRuns } from './runs/executor.js';
import { addSampleData, SAMPLE_ENVIRONMENT, SAMPLE_PROJECT } from './sample-data.js';

class TemporalUnreachableError extends Error {}

/** Connects to Temporal, retrying for about a minute while it starts (for example in Docker Compose). */
async function connectTemporal(address: string, namespace: string): Promise<Client> {
  let last: unknown;
  for (let i = 1; i <= 30; i++) {
    try {
      return new Client({ connection: await Connection.connect({ address }), namespace });
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
  throw new TemporalUnreachableError(
    `The API cannot reach Temporal at ${address} (${(last as Error)?.message ?? String(last)}). ` +
      'Check that Temporal is running and that CW_TEMPORAL_ADDRESS is right, or set CW_RUN_EXECUTOR=in-process.',
  );
}

try {
  const config = loadConfig(process.env);
  const db = createDatabase(config.db);
  await waitForDatabase(db, config.db);
  const applied = await migrateToLatest(db);
  console.log(
    applied.length > 0
      ? `Database ${describeDatabase(config.db)}: applied ${applied.join(', ')}`
      : `Database ${describeDatabase(config.db)}: schema is up to date`,
  );
  if (config.sampleData) {
    const sample = await addSampleData(db, config.flowsRoot);
    console.log(
      sample.added
        ? `Sample data: added project "${SAMPLE_PROJECT.slug}" with environment "${SAMPLE_ENVIRONMENT}" (CW_SAMPLE_DATA=on).`
        : `Sample data: not added, because ${sample.reason}.`,
    );
  }
  let temporalClient: Client | undefined;
  if (config.runExecutor === 'temporal') {
    // Runs live in Temporal and survive API restarts, so unfinished runs are left alone.
    temporalClient = await connectTemporal(config.temporal.address, config.temporal.namespace);
    console.log(`Runs execute in Temporal at ${config.temporal.address} (namespace ${config.temporal.namespace})`);
  } else {
    const interrupted = await markInterruptedRuns(db);
    if (interrupted > 0) console.warn(`Marked ${interrupted} run(s) as error: they were unfinished when the API last stopped.`);
    console.log('Runs execute in this process (CW_RUN_EXECUTOR=in-process)');
  }
  const app = await createApp(config, { db, closeDatabaseOnShutdown: true, ...(temporalClient ? { temporalClient } : {}) });
  if (config.bootstrapToken !== undefined) {
    console.warn(
      'CW_BOOTSTRAP_TOKEN is set. Use it only to create real tokens with POST /v1/tokens, then remove it and restart the API.',
    );
  }
  const flowsRoot = await stat(config.flowsRoot).catch(() => undefined);
  if (flowsRoot?.isDirectory()) console.log(`Reading project flows from ${config.flowsRoot}`);
  else console.warn(`CW_FLOWS_ROOT is ${config.flowsRoot}, which is not a folder. Flow listings will fail until it exists.`);
  if (config.github) {
    const every = config.gitSyncSeconds === 0 ? 'only when asked (CW_GIT_SYNC_SECONDS is 0)' : `every ${config.gitSyncSeconds} seconds`;
    console.log(`Linked GitHub repositories are pulled into ${config.reposDir} ${every}.`);
  }
  if (config.runExecutor === 'temporal') {
    console.log('Secrets for runs are read by the orchestrator workers (their CW_SECRETS_PROVIDER or CW_SECRETS_DIR).');
  }
  if (config.secrets === undefined) {
    if (config.runExecutor !== 'temporal') console.warn('Neither CW_SECRETS_PROVIDER nor CW_SECRETS_DIR is set, so runs get no secret values. Steps that use ${secrets.name} will fail.');
  } else if (config.secrets.provider === 'folder' && !(await stat(config.secrets.dir).catch(() => undefined))?.isDirectory()) {
    console.warn(`CW_SECRETS_DIR is ${config.secrets.dir}, which is not a folder. Steps that use \${secrets.name} will fail until it exists.`);
  } else {
    console.log(`Reading secrets from ${describeSecretSettings(config.secrets)}`);
  }
  if (config.artifacts === undefined) console.warn('CW_ARTIFACTS_ENDPOINT is not set, so screenshots are not kept and evidence files have no download links.');
  else console.log(`Evidence files: bucket ${config.artifacts.bucket} at ${config.artifacts.endpoint}, links valid ${config.artifacts.linkSeconds} s`);
  await app.listen(config.port);
  console.log(`Chainwright API listening on port ${config.port}`);
} catch (err) {
  if (err instanceof ConfigError || err instanceof DatabaseStartupError || err instanceof TemporalUnreachableError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
