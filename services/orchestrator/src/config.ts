/** Settings for the orchestrator worker, read from environment variables. */
export interface OrchestratorConfig {
  /** host:port of the Temporal frontend. */
  temporalAddress: string;
  namespace: string;
  taskQueue: string;
  secretsDir?: string;
}

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string | undefined => {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
};

export function loadConfig(env: Env): OrchestratorConfig {
  const config: OrchestratorConfig = {
    temporalAddress: read(env, 'CW_TEMPORAL_ADDRESS') ?? 'localhost:7233',
    namespace: read(env, 'CW_TEMPORAL_NAMESPACE') ?? 'default',
    taskQueue: read(env, 'CW_TASK_QUEUE') ?? 'chainwright-flows',
  };
  const secretsDir = read(env, 'CW_SECRETS_DIR');
  if (secretsDir !== undefined) config.secretsDir = secretsDir;
  return config;
}
