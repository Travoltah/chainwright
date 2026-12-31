/** Settings for the orchestrator worker, read from environment variables. */
import { resolve } from 'node:path';
import { readArtifactSettings, readSecretSettings, type ArtifactSettings, type SecretSettings } from '@chainwright/runs';
import type { DatabaseSettings } from '@chainwright/store';
import { QUEUE_NAMES, type QueueName } from './types.js';

export interface OrchestratorConfig {
  /** host:port of the Temporal frontend. */
  temporalAddress: string;
  namespace: string;
  /** Queues this worker serves. */
  queues: QueueName[];
  db: DatabaseSettings;
  /** Where flow secrets come from (CW_SECRETS_PROVIDER, CW_SECRETS_DIR, CW_VAULT_*); none when unset. */
  secrets?: SecretSettings;
  /** Evidence storage (CW_ARTIFACTS_*); without it, screenshots are not kept. */
  artifacts?: ArtifactSettings;
  /** The flows folder (CW_FLOWS_ROOT), the same one the API reads; scheduled runs read their flows from it. */
  flowsRoot?: string;
  /** The repositories folder (CW_REPOS_DIR), the same one the API syncs linked repositories into (ADR 0030). */
  reposDir?: string;
  /**
   * The LLM gateway (CW_GATEWAY_URL and CW_GATEWAY_TOKEN). Healing compares names by meaning through its embedding
   * model when it has one (build plan 12.3c); without it, healing uses rules alone.
   */
  gateway?: { url: string; token: string };
}

/** Thrown when settings are missing or invalid; lists every problem at once. */
export class OrchestratorConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The orchestrator cannot start because of its configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'OrchestratorConfigError';
  }
}

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string | undefined => {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
};

export function loadConfig(env: Env): OrchestratorConfig {
  const problems: string[] = [];
  const queues = (read(env, 'CW_WORKER_QUEUES') ?? QUEUE_NAMES.join(','))
    .split(',')
    .map((q) => q.trim())
    .filter(Boolean);
  const unknown = queues.filter((q) => !(QUEUE_NAMES as string[]).includes(q));
  if (unknown.length > 0) {
    problems.push(`CW_WORKER_QUEUES has unknown queue(s): ${unknown.join(', ')}. Use any of: ${QUEUE_NAMES.join(', ')}.`);
  }
  const port = Number(read(env, 'CW_DB_PORT') ?? '5432');
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`CW_DB_PORT is "${read(env, 'CW_DB_PORT')}"; set it to a port number.`);
  const user = read(env, 'CW_DB_USER');
  const password = env['CW_DB_PASSWORD'];
  if (user === undefined) problems.push('CW_DB_USER is not set. Set it to the Postgres user the orchestrator connects as.');
  if (password === undefined || password === '') problems.push("CW_DB_PASSWORD is not set. Set it to that user's password.");
  const artifacts = readArtifactSettings(env);
  problems.push(...artifacts.problems);
  const secrets = readSecretSettings(env, problems);
  const gatewayUrl = read(env, 'CW_GATEWAY_URL');
  const gatewayToken = read(env, 'CW_GATEWAY_TOKEN');
  if (gatewayUrl !== undefined) {
    if (!/^https?:\/\/[^\s/]+/.test(gatewayUrl)) problems.push(`CW_GATEWAY_URL is "${gatewayUrl}"; set it to the LLM gateway's address, such as http://llm-gateway:8090.`);
    if (gatewayToken === undefined) problems.push('CW_GATEWAY_URL is set, but CW_GATEWAY_TOKEN is not. Set it to the gateway token, so healing can use its embedding model.');
  }
  if (problems.length > 0) throw new OrchestratorConfigError(problems);

  const config: OrchestratorConfig = {
    temporalAddress: read(env, 'CW_TEMPORAL_ADDRESS') ?? 'localhost:7233',
    namespace: read(env, 'CW_TEMPORAL_NAMESPACE') ?? 'default',
    queues: queues as QueueName[],
    db: {
      host: read(env, 'CW_DB_HOST') ?? 'localhost',
      port,
      user: user ?? '',
      password: password ?? '',
      database: read(env, 'CW_DB_NAME') ?? 'chainwright',
    },
  };
  if (secrets !== undefined) config.secrets = secrets;
  if (artifacts.settings) config.artifacts = artifacts.settings;
  const flowsRoot = read(env, 'CW_FLOWS_ROOT');
  if (flowsRoot !== undefined) config.flowsRoot = resolve(flowsRoot);
  const reposDir = read(env, 'CW_REPOS_DIR');
  if (reposDir !== undefined) config.reposDir = resolve(reposDir);
  if (gatewayUrl !== undefined && gatewayToken !== undefined) config.gateway = { url: gatewayUrl.replace(/\/+$/, ''), token: gatewayToken };
  return config;
}
