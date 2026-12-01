import { resolve } from 'node:path';
import type { StepCompiler } from '@chainwright/author';
import type { JWTVerifyGetKey } from 'jose';
import { keycloakJwksUrl, type OidcSettings } from './auth/oidc.js';
import { readArtifactSettings, type ArtifactSettings } from '@chainwright/runs';

/** Settings for the API service, read from environment variables (ADR 0016). */
export interface ApiConfig {
  port: number;
  db: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  };
  /** Folder that every project's flowsPath is inside (CW_FLOWS_ROOT), as an absolute path. */
  flowsRoot: string;
  /** First admin token, used to create real tokens. */
  bootstrapToken?: string;
  /** Folder the secret provider reads, one file per secret name. */
  secretsDir?: string;
  /** Where runs execute: in this process, or in Temporal workers (ADR 0017). */
  runExecutor: 'in-process' | 'temporal';
  /** Temporal frontend, host:port, and namespace (temporal mode). */
  temporal: { address: string; namespace: string };
  /** Evidence storage (CW_ARTIFACTS_*): download links, and uploads from in-process runs. */
  artifacts?: ArtifactSettings;
  /** Single sign-on through Keycloak (CW_OIDC_*), so studio users can call the API (ADR 0026). */
  oidc?: OidcSettings;
  /** Signing keys to use instead of fetching them from oidc.jwksUrl. Tests only. */
  oidcKeys?: JWTVerifyGetKey;
  /** The LLM gateway the studio's plain-English editor uses for the AI Author (CW_GATEWAY_URL, ADR 0027). */
  gatewayUrl?: string;
  /** The Author's compiler for a project, instead of one through the gateway. Tests only. */
  makeCompiler?: (project: string) => StepCompiler;
}

/** Thrown when environment variables are missing or invalid; lists every problem at once. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The API cannot start because of its configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

function readPort(env: Env, name: string, fallback: number, problems: string[]): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    problems.push(`${name} is "${raw}"; set it to a port number between 0 and 65535.`);
    return fallback;
  }
  return value;
}

function readRequired(env: Env, name: string, hint: string, problems: string[]): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    problems.push(`${name} is not set. ${hint}`);
    return '';
  }
  return value;
}

function readOptional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Reads the API configuration. Database settings are separate fields, never a connection URL. */
export function loadConfig(env: Env): ApiConfig {
  const problems: string[] = [];
  const config: ApiConfig = {
    port: readPort(env, 'CW_API_PORT', 3000, problems),
    db: {
      host: readOptional(env, 'CW_DB_HOST') ?? 'localhost',
      port: readPort(env, 'CW_DB_PORT', 5432, problems),
      user: readRequired(env, 'CW_DB_USER', 'Set it to the Postgres user the API connects as.', problems),
      password: readRequired(
        env,
        'CW_DB_PASSWORD',
        "Set it to that user's password (in Compose it comes from POSTGRES_PASSWORD in deploy/compose/.env).",
        problems,
      ),
      database: readOptional(env, 'CW_DB_NAME') ?? 'chainwright',
    },
    flowsRoot: resolve(readOptional(env, 'CW_FLOWS_ROOT') ?? '.'),
    runExecutor: 'in-process',
    temporal: {
      address: readOptional(env, 'CW_TEMPORAL_ADDRESS') ?? 'localhost:7233',
      namespace: readOptional(env, 'CW_TEMPORAL_NAMESPACE') ?? 'default',
    },
  };
  const bootstrapToken = readOptional(env, 'CW_BOOTSTRAP_TOKEN');
  if (bootstrapToken !== undefined) {
    if (bootstrapToken.length < 32) {
      problems.push('CW_BOOTSTRAP_TOKEN is too short; use at least 32 random characters, or leave it unset.');
    }
    config.bootstrapToken = bootstrapToken;
  }
  const secretsDir = readOptional(env, 'CW_SECRETS_DIR');
  if (secretsDir !== undefined) config.secretsDir = secretsDir;
  const executor = readOptional(env, 'CW_RUN_EXECUTOR') ?? 'in-process';
  if (executor === 'in-process' || executor === 'temporal') config.runExecutor = executor;
  else problems.push(`CW_RUN_EXECUTOR is "${executor}"; set it to in-process or temporal.`);
  const issuer = readOptional(env, 'CW_OIDC_ISSUER');
  if (issuer !== undefined) {
    const jwksUrl = readOptional(env, 'CW_OIDC_JWKS_URL') ?? keycloakJwksUrl(issuer);
    for (const [name, value] of [['CW_OIDC_ISSUER', issuer], ['CW_OIDC_JWKS_URL', jwksUrl]] as const) {
      if (!/^https?:\/\/[^\s/]+/.test(value)) problems.push(`${name} is "${value}"; set it to a URL such as http://keycloak:8080/realms/chainwright.`);
    }
    config.oidc = { issuer: issuer.replace(/\/$/, ''), jwksUrl, audience: readOptional(env, 'CW_OIDC_AUDIENCE') ?? 'chainwright-api' };
  } else if (readOptional(env, 'CW_OIDC_JWKS_URL') !== undefined || readOptional(env, 'CW_OIDC_AUDIENCE') !== undefined) {
    problems.push('CW_OIDC_JWKS_URL or CW_OIDC_AUDIENCE is set, but CW_OIDC_ISSUER is not. Set CW_OIDC_ISSUER to turn on single sign-on, or unset the others.');
  }
  const gatewayUrl = readOptional(env, 'CW_GATEWAY_URL');
  if (gatewayUrl !== undefined) {
    if (!/^https?:\/\/[^\s/]+/.test(gatewayUrl)) problems.push(`CW_GATEWAY_URL is "${gatewayUrl}"; set it to the LLM gateway's address, such as http://llm-gateway:8090.`);
    if (readOptional(env, 'CW_GATEWAY_TOKEN') === undefined) problems.push('CW_GATEWAY_URL is set, but CW_GATEWAY_TOKEN is not. Set it to the gateway token, so the API can call the AI Author.');
    config.gatewayUrl = gatewayUrl.replace(/\/+$/, '');
  }
  const artifacts = readArtifactSettings(env);
  problems.push(...artifacts.problems);
  if (artifacts.settings) config.artifacts = artifacts.settings;
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
