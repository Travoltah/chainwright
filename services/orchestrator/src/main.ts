/** The orchestrator worker process: `node dist/main.js` (ADR 0017). */
import { FolderSecretProvider } from '@chainwright/engine';
import { createActivities } from './activities.js';
import { loadConfig } from './config.js';
import { connectToTemporal, createWorker, TemporalUnreachableError } from './worker.js';

try {
  const config = loadConfig(process.env);
  const connection = await connectToTemporal(config.temporalAddress);
  if (config.secretsDir === undefined) console.warn('CW_SECRETS_DIR is not set, so flows get no secret values.');
  else console.log(`Reading secrets from ${config.secretsDir}`);
  const worker = await createWorker({
    connection,
    namespace: config.namespace,
    taskQueue: config.taskQueue,
    activities: createActivities(config.secretsDir !== undefined ? { secrets: new FolderSecretProvider(config.secretsDir) } : {}),
  });
  console.log(`Chainwright orchestrator connected to ${config.temporalAddress} (namespace ${config.namespace}), serving task queue ${config.taskQueue}`);
  await worker.run();
  await connection.close();
} catch (err) {
  if (err instanceof TemporalUnreachableError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
