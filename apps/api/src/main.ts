import { stat } from 'node:fs/promises';
import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase, DatabaseStartupError, describeDatabase, migrateToLatest, waitForDatabase } from './db/database.js';
import { markInterruptedRuns } from './runs/executor.js';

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
  const interrupted = await markInterruptedRuns(db);
  if (interrupted > 0) console.warn(`Marked ${interrupted} run(s) as error: they were unfinished when the API last stopped.`);
  const app = await createApp(config, { db, closeDatabaseOnShutdown: true });
  if (config.bootstrapToken !== undefined) {
    console.warn(
      'CW_BOOTSTRAP_TOKEN is set. Use it only to create real tokens with POST /v1/tokens, then remove it and restart the API.',
    );
  }
  const flowsRoot = await stat(config.flowsRoot).catch(() => undefined);
  if (flowsRoot?.isDirectory()) console.log(`Reading project flows from ${config.flowsRoot}`);
  else console.warn(`CW_FLOWS_ROOT is ${config.flowsRoot}, which is not a folder. Flow listings will fail until it exists.`);
  if (config.secretsDir === undefined) {
    console.warn('CW_SECRETS_DIR is not set, so runs get no secret values. Steps that use ${secrets.name} will fail.');
  } else if ((await stat(config.secretsDir).catch(() => undefined))?.isDirectory()) {
    console.log(`Reading secrets from ${config.secretsDir}`);
  } else {
    console.warn(`CW_SECRETS_DIR is ${config.secretsDir}, which is not a folder. Steps that use \${secrets.name} will fail until it exists.`);
  }
  await app.listen(config.port);
  console.log(`Chainwright API listening on port ${config.port}`);
} catch (err) {
  if (err instanceof ConfigError || err instanceof DatabaseStartupError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
