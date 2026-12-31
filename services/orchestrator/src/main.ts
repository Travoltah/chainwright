/** The orchestrator worker process: `node dist/main.js` (ADR 0017). */
import { GatewayClient } from '@chainwright/llm';
import { describeSecretSettings, S3ArtifactStore, secretProviderFrom } from '@chainwright/runs';
import { createDatabase, DatabaseStartupError, describeDatabase, migrateToLatest, waitForDatabase } from '@chainwright/store';
import { loadConfig, OrchestratorConfigError } from './config.js';
import { QUEUES } from './types.js';
import { connectToTemporal, createWorkers, TemporalUnreachableError } from './worker.js';

try {
  const config = loadConfig(process.env);
  const db = createDatabase(config.db, { applicationName: 'chainwright-orchestrator' });
  await waitForDatabase(db, config.db, { service: 'orchestrator' });
  // The API applies migrations too; the migrator's lock makes running it from both safe.
  await migrateToLatest(db, 'orchestrator');
  const connection = await connectToTemporal(config.temporalAddress);
  if (config.secrets === undefined) console.warn('Neither CW_SECRETS_PROVIDER nor CW_SECRETS_DIR is set, so flows get no secret values.');
  else console.log(`Reading secrets from ${describeSecretSettings(config.secrets)}`);
  if (config.artifacts === undefined) console.warn('CW_ARTIFACTS_ENDPOINT is not set, so screenshots are not kept.');
  else console.log(`Storing evidence files in bucket ${config.artifacts.bucket} at ${config.artifacts.endpoint}`);
  if (config.queues.includes('flows')) {
    if (config.flowsRoot === undefined) console.warn('CW_FLOWS_ROOT is not set, so runs started by schedules end in error.');
    else console.log(`Reading flows for scheduled runs from ${config.flowsRoot}`);
  }
  const gateway = config.gateway;
  if (gateway === undefined) console.log('CW_GATEWAY_URL is not set, so healing compares elements by rules alone.');
  else console.log(`Healing compares names by meaning through the LLM gateway at ${gateway.url}, when it has an embedding model`);

  const workers = await createWorkers({
    connection,
    namespace: config.namespace,
    db,
    queues: config.queues,
    ...(config.secrets !== undefined ? { secrets: secretProviderFrom(config.secrets) } : {}),
    ...(config.artifacts !== undefined ? { artifacts: new S3ArtifactStore(config.artifacts) } : {}),
    ...(config.flowsRoot !== undefined ? { flowsRoot: config.flowsRoot } : {}),
    ...(config.reposDir !== undefined ? { reposDir: config.reposDir } : {}),
    // Healing must stay within its budget of a few seconds, so an embedding call gives up sooner than an Author call.
    ...(gateway !== undefined ? { embedderFor: (project: string) => new GatewayClient({ url: gateway.url, token: gateway.token, project, timeoutMs: 8_000 }) } : {}),
  });
  const served = config.queues.map((q) => QUEUES[q]).join(', ');
  console.log(
    `Chainwright orchestrator connected to ${config.temporalAddress} (namespace ${config.namespace}) and ${describeDatabase(config.db)}, ` +
      `serving ${served}${workers.workerQueue ? ` and ${workers.workerQueue}` : ''}`,
  );
  await workers.run();
  await connection.close();
  await db.destroy();
} catch (err) {
  if (err instanceof OrchestratorConfigError || err instanceof TemporalUnreachableError || err instanceof DatabaseStartupError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
