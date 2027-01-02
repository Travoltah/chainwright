import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StepCompiler } from '@chainwright/author';
import type { JWTVerifyGetKey } from 'jose';
import { keycloakJwksUrl, type OidcSettings } from './auth/oidc.js';
import { readArtifactSettings, readSecretSettings, type ArtifactSettings, type SecretSettings } from '@chainwright/runs';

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
  /** Where linked repositories are mirrored and checked out (CW_REPOS_DIR), as an absolute path (ADR 0030). */
  reposDir: string;
  /** The Chainwright GitHub App (CW_GITHUB_*). Without it, projects cannot be linked to GitHub repositories. */
  github?: { appId: string; privateKey: string; apiUrl: string; gitUrl: string };
  /**
   * GitLab (CW_GITLAB_*, ADR 0073): the REST API, where projects are cloned from, and the access token. Without it,
   * projects cannot be linked to GitLab repositories.
   */
  gitlab?: { apiUrl: string; gitUrl: string; token: string };
  /** The secret token GitLab sends with its webhooks (CW_GITLAB_WEBHOOK_SECRET); without it they are refused. */
  gitlabWebhookSecret?: string;
  /**
   * Bitbucket Cloud (CW_BITBUCKET_*, ADR 0074): the REST API, where repositories are cloned from, and the access
   * token. Without it, projects cannot be linked to Bitbucket repositories.
   */
  bitbucket?: { apiUrl: string; gitUrl: string; token: string };
  /** The secret Bitbucket signs its webhooks with (CW_BITBUCKET_WEBHOOK_SECRET); without it they are refused. */
  bitbucketWebhookSecret?: string;
  /**
   * Azure DevOps (CW_AZURE_DEVOPS_*, ADR 0075): the organization's or collection's address, where repositories are
   * cloned from when that differs, and the personal access token. Without it, projects cannot be linked to Azure Repos.
   */
  azureDevOps?: { url: string; gitUrl?: string; token: string };
  /** The password of Azure DevOps' service hooks (CW_AZURE_DEVOPS_WEBHOOK_SECRET); without it they are refused. */
  azureDevOpsWebhookSecret?: string;
  /** How often linked repositories are pulled, in seconds (CW_GIT_SYNC_SECONDS); 0 turns the background pull off. */
  gitSyncSeconds: number;
  /**
   * The secret the GitHub App signs its webhooks with (CW_GITHUB_WEBHOOK_SECRET, ADR 0032). Without it, webhooks
   * are refused, so pull requests are not checked and pushes do not pull.
   */
  githubWebhookSecret?: string;
  /** The studio's address as people reach it (CW_STUDIO_URL); commit statuses link to the run there. */
  studioUrl?: string;
  /**
   * Add the Examples project and its public environment when the database has no projects (CW_SAMPLE_DATA=on;
   * Docker Compose turns it on). Default off.
   */
  sampleData: boolean;
  /** First admin token, used to create real tokens. */
  bootstrapToken?: string;
  /** CW_SCIM_TOKEN: the token the organisation's directory sends to /v1/scim; SCIM is off without it (ADR 0068). */
  scimToken?: string;
  /** Where flow secrets come from (CW_SECRETS_PROVIDER, CW_SECRETS_DIR, CW_VAULT_*); none when unset. */
  secrets?: SecretSettings;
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
  /** ClickHouse, where finished runs are copied for trends (CW_CLICKHOUSE_*, ADR 0064). Unset: nothing is copied. */
  clickhouse?: ClickHouseSettings;
  /** How often the connector outbox delivers and finished runs are looked at for statuses and defects, in milliseconds. Tests only. */
  checksPollMs?: number;
  /** The Author's compiler for a project, instead of one through the gateway. Tests only. */
  makeCompiler?: (project: string) => StepCompiler;
}

/** Where ClickHouse is. Separate fields, never a connection URL with credentials in it. */
export interface ClickHouseSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** https instead of http. */
  tls: boolean;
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

/** The ClickHouse settings, when CW_CLICKHOUSE_HOST is set (ADR 0064). */
function readClickHouse(env: Env, problems: string[]): ClickHouseSettings | undefined {
  const host = readOptional(env, 'CW_CLICKHOUSE_HOST');
  // Without a host the other settings are unused: Compose passes them whether or not the analytics profile is on.
  if (host === undefined) return undefined;
  if (/[/:@\s]/.test(host)) problems.push(`CW_CLICKHOUSE_HOST is "${host.replace(/\/\/[^@/]*@/, '//…@')}"; set it to the host name only, such as clickhouse, and the port, user and password in their own variables.`);
  const tls = readOptional(env, 'CW_CLICKHOUSE_TLS') ?? 'false';
  if (tls !== 'true' && tls !== 'false') problems.push(`CW_CLICKHOUSE_TLS is "${tls}"; set it to true (https) or false (http).`);
  return {
    host,
    port: readPort(env, 'CW_CLICKHOUSE_PORT', 8123, problems),
    user: readOptional(env, 'CW_CLICKHOUSE_USER') ?? 'default',
    password: env['CW_CLICKHOUSE_PASSWORD'] ?? '',
    database: readOptional(env, 'CW_CLICKHOUSE_DATABASE') ?? 'chainwright',
    tls: tls === 'true',
  };
}

/** The GitHub App settings, when CW_GITHUB_APP_ID is set. The private key is read from a file, never from a variable. */
function readGitHub(env: Env, problems: string[]): ApiConfig['github'] {
  const appId = readOptional(env, 'CW_GITHUB_APP_ID');
  const keyFile = readOptional(env, 'CW_GITHUB_APP_PRIVATE_KEY_FILE');
  if (appId === undefined && keyFile === undefined) return undefined;
  if (appId === undefined || !/^\d+$/.test(appId)) {
    problems.push(`CW_GITHUB_APP_ID is ${appId === undefined ? 'not set' : `"${appId}"`}; set it to the GitHub App's id, a number from the app's settings page.`);
  }
  let privateKey = '';
  if (keyFile === undefined) problems.push('CW_GITHUB_APP_PRIVATE_KEY_FILE is not set. Set it to the path of the GitHub App\'s private key (.pem).');
  else {
    try {
      privateKey = readFileSync(keyFile, 'utf8');
    } catch {
      problems.push(`CW_GITHUB_APP_PRIVATE_KEY_FILE is "${keyFile}", but that file cannot be read. Check the path and that the API can read it.`);
    }
  }
  const apiUrl = readOptional(env, 'CW_GITHUB_API_URL') ?? 'https://api.github.com';
  const gitUrl = readOptional(env, 'CW_GITHUB_URL') ?? 'https://github.com';
  for (const [name, value] of [['CW_GITHUB_API_URL', apiUrl], ['CW_GITHUB_URL', gitUrl]] as const) {
    if (!/^(https?|file):\/\/\S+/.test(value)) problems.push(`${name} is "${value}"; set it to a URL such as https://github.com.`);
  }
  return { appId: appId ?? '', privateKey, apiUrl: apiUrl.replace(/\/+$/, ''), gitUrl: gitUrl.replace(/\/+$/, '') };
}

/**
 * The GitLab settings, when CW_GITLAB_TOKEN_FILE is set (ADR 0073). The token is read from a file, never from a
 * variable. CW_GITLAB_URL is gitlab.com unless set; the REST API is under it at /api/v4 unless CW_GITLAB_API_URL says
 * otherwise.
 */
function readGitLab(env: Env, problems: string[]): ApiConfig['gitlab'] {
  const tokenFile = readOptional(env, 'CW_GITLAB_TOKEN_FILE');
  const url = readOptional(env, 'CW_GITLAB_URL');
  const api = readOptional(env, 'CW_GITLAB_API_URL');
  if (tokenFile === undefined) {
    if (url !== undefined || api !== undefined) problems.push('CW_GITLAB_URL is set, but CW_GITLAB_TOKEN_FILE is not. Set it to the path of a file holding a GitLab access token with the api scope.');
    return undefined;
  }
  let token = '';
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) problems.push(`CW_GITLAB_TOKEN_FILE is "${tokenFile}", but that file is empty. Put a GitLab access token with the api scope in it.`);
  } catch {
    problems.push(`CW_GITLAB_TOKEN_FILE is "${tokenFile}", but that file cannot be read. Check the path and that the API can read it.`);
  }
  const gitUrl = (url ?? 'https://gitlab.com').replace(/\/+$/, '');
  const apiUrl = (api ?? `${gitUrl}/api/v4`).replace(/\/+$/, '');
  for (const [name, value] of [['CW_GITLAB_URL', gitUrl], ['CW_GITLAB_API_URL', apiUrl]] as const) {
    if (!/^(https?|file):\/\/\S+/.test(value)) problems.push(`${name} is "${value}"; set it to a URL such as https://gitlab.com.`);
  }
  return { apiUrl, gitUrl, token };
}

/**
 * The Bitbucket Cloud settings, when CW_BITBUCKET_TOKEN_FILE is set (ADR 0074). The token is read from a file, never
 * from a variable. Repositories are cloned from https://bitbucket.org and the REST API is https://api.bitbucket.org/2.0
 * unless CW_BITBUCKET_URL and CW_BITBUCKET_API_URL say otherwise (for a proxy, or a stand-in in tests).
 */
function readBitbucket(env: Env, problems: string[]): ApiConfig['bitbucket'] {
  const tokenFile = readOptional(env, 'CW_BITBUCKET_TOKEN_FILE');
  const url = readOptional(env, 'CW_BITBUCKET_URL');
  const api = readOptional(env, 'CW_BITBUCKET_API_URL');
  if (tokenFile === undefined) {
    if (url !== undefined || api !== undefined) problems.push('CW_BITBUCKET_URL or CW_BITBUCKET_API_URL is set, but CW_BITBUCKET_TOKEN_FILE is not. Set it to the path of a file holding a Bitbucket access token.');
    return undefined;
  }
  let token = '';
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) problems.push(`CW_BITBUCKET_TOKEN_FILE is "${tokenFile}", but that file is empty. Put a Bitbucket access token in it.`);
  } catch {
    problems.push(`CW_BITBUCKET_TOKEN_FILE is "${tokenFile}", but that file cannot be read. Check the path and that the API can read it.`);
  }
  const gitUrl = (url ?? 'https://bitbucket.org').replace(/\/+$/, '');
  const apiUrl = (api ?? 'https://api.bitbucket.org/2.0').replace(/\/+$/, '');
  for (const [name, value] of [['CW_BITBUCKET_URL', gitUrl], ['CW_BITBUCKET_API_URL', apiUrl]] as const) {
    if (!/^(https?|file):\/\/\S+/.test(value)) problems.push(`${name} is "${value}"; set it to a URL such as https://bitbucket.org.`);
  }
  return { apiUrl, gitUrl, token };
}

/**
 * The Azure DevOps settings, when CW_AZURE_DEVOPS_TOKEN_FILE is set (ADR 0075). The token is read from a file, never
 * from a variable. CW_AZURE_DEVOPS_URL is the organization (https://dev.azure.com/acme) or, for Azure DevOps Server,
 * the collection (https://devops.example.com/DefaultCollection); CW_AZURE_DEVOPS_GIT_URL is only for a proxy or tests.
 */
function readAzureDevOps(env: Env, problems: string[]): ApiConfig['azureDevOps'] {
  const tokenFile = readOptional(env, 'CW_AZURE_DEVOPS_TOKEN_FILE');
  const url = readOptional(env, 'CW_AZURE_DEVOPS_URL');
  const git = readOptional(env, 'CW_AZURE_DEVOPS_GIT_URL');
  if (tokenFile === undefined) {
    if (url !== undefined || git !== undefined) problems.push('CW_AZURE_DEVOPS_URL or CW_AZURE_DEVOPS_GIT_URL is set, but CW_AZURE_DEVOPS_TOKEN_FILE is not. Set it to the path of a file holding an Azure DevOps personal access token.');
    return undefined;
  }
  let token = '';
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) problems.push(`CW_AZURE_DEVOPS_TOKEN_FILE is "${tokenFile}", but that file is empty. Put an Azure DevOps personal access token in it.`);
  } catch {
    problems.push(`CW_AZURE_DEVOPS_TOKEN_FILE is "${tokenFile}", but that file cannot be read. Check the path and that the API can read it.`);
  }
  if (url === undefined) {
    problems.push("CW_AZURE_DEVOPS_TOKEN_FILE is set, but CW_AZURE_DEVOPS_URL is not. Set it to your organization's address, such as https://dev.azure.com/acme, or your Azure DevOps Server collection's.");
    return undefined;
  }
  const clean = url.replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+\/\S+/.test(clean)) problems.push(`CW_AZURE_DEVOPS_URL is "${url}"; set it to your organization's address, such as https://dev.azure.com/acme (with the organization's name).`);
  const config: NonNullable<ApiConfig['azureDevOps']> = { url: clean, token };
  if (git !== undefined) {
    const gitUrl = git.replace(/\/+$/, '');
    if (!/^(https?|file):\/\/\S+/.test(gitUrl)) problems.push(`CW_AZURE_DEVOPS_GIT_URL is "${git}"; set it to a URL, or leave it out to clone from CW_AZURE_DEVOPS_URL.`);
    config.gitUrl = gitUrl;
  }
  return config;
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
    reposDir: resolve(readOptional(env, 'CW_REPOS_DIR') ?? '.chainwright/repos'),
    gitSyncSeconds: 300,
    sampleData: false,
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
  const scimToken = readOptional(env, 'CW_SCIM_TOKEN');
  if (scimToken !== undefined) {
    if (scimToken.length < 32) problems.push('CW_SCIM_TOKEN is too short; use at least 32 random characters, or leave it unset to turn SCIM off.');
    else if (scimToken === bootstrapToken) problems.push('CW_SCIM_TOKEN is the same as CW_BOOTSTRAP_TOKEN; give the directory a token of its own.');
    else config.scimToken = scimToken;
  }
  const secrets = readSecretSettings(env, problems);
  if (secrets !== undefined) config.secrets = secrets;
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
  const github = readGitHub(env, problems);
  if (github) config.github = github;
  const webhookSecret = readOptional(env, 'CW_GITHUB_WEBHOOK_SECRET');
  if (webhookSecret !== undefined) {
    if (!github) problems.push('CW_GITHUB_WEBHOOK_SECRET is set, but CW_GITHUB_APP_ID is not. Set up the GitHub App first (see the GitHub guide), or unset the webhook secret.');
    if (webhookSecret.length < 16) problems.push('CW_GITHUB_WEBHOOK_SECRET is too short; use at least 16 random characters, and set the same value as the webhook secret in the GitHub App.');
    config.githubWebhookSecret = webhookSecret;
  }
  const gitlab = readGitLab(env, problems);
  if (gitlab) config.gitlab = gitlab;
  const gitlabSecret = readOptional(env, 'CW_GITLAB_WEBHOOK_SECRET');
  if (gitlabSecret !== undefined) {
    if (!gitlab) problems.push('CW_GITLAB_WEBHOOK_SECRET is set, but CW_GITLAB_TOKEN_FILE is not. Connect the API to GitLab first (see the GitLab guide), or unset the webhook secret.');
    if (gitlabSecret.length < 16) problems.push('CW_GITLAB_WEBHOOK_SECRET is too short; use at least 16 random characters, and set the same value as the secret token of the webhook in GitLab.');
    config.gitlabWebhookSecret = gitlabSecret;
  }
  const bitbucket = readBitbucket(env, problems);
  if (bitbucket) config.bitbucket = bitbucket;
  const bitbucketSecret = readOptional(env, 'CW_BITBUCKET_WEBHOOK_SECRET');
  if (bitbucketSecret !== undefined) {
    if (!bitbucket) problems.push('CW_BITBUCKET_WEBHOOK_SECRET is set, but CW_BITBUCKET_TOKEN_FILE is not. Connect the API to Bitbucket first (see the Bitbucket guide), or unset the webhook secret.');
    if (bitbucketSecret.length < 16) problems.push('CW_BITBUCKET_WEBHOOK_SECRET is too short; use at least 16 random characters, and set the same value as the secret of the webhook in Bitbucket.');
    config.bitbucketWebhookSecret = bitbucketSecret;
  }
  const azureDevOps = readAzureDevOps(env, problems);
  if (azureDevOps) config.azureDevOps = azureDevOps;
  const azureSecret = readOptional(env, 'CW_AZURE_DEVOPS_WEBHOOK_SECRET');
  if (azureSecret !== undefined) {
    if (readOptional(env, 'CW_AZURE_DEVOPS_TOKEN_FILE') === undefined) problems.push('CW_AZURE_DEVOPS_WEBHOOK_SECRET is set, but CW_AZURE_DEVOPS_TOKEN_FILE is not. Connect the API to Azure DevOps first (see the Azure Repos guide), or unset the webhook secret.');
    if (azureSecret.length < 16) problems.push("CW_AZURE_DEVOPS_WEBHOOK_SECRET is too short; use at least 16 random characters, and set the same value as the password of the service hook's basic authentication in Azure DevOps.");
    config.azureDevOpsWebhookSecret = azureSecret;
  }
  const studioUrl = readOptional(env, 'CW_STUDIO_URL');
  if (studioUrl !== undefined) {
    if (!/^https?:\/\/[^\s/]+/.test(studioUrl)) problems.push(`CW_STUDIO_URL is "${studioUrl}"; set it to the studio's address as people reach it, such as https://chainwright.example.com.`);
    else config.studioUrl = studioUrl.replace(/\/+$/, '');
  }
  const syncRaw = readOptional(env, 'CW_GIT_SYNC_SECONDS');
  if (syncRaw !== undefined) {
    const seconds = Number(syncRaw);
    if (!Number.isInteger(seconds) || seconds < 0 || (seconds > 0 && seconds < 30)) problems.push(`CW_GIT_SYNC_SECONDS is "${syncRaw}"; set it to 0 (off) or a whole number of seconds from 30 up.`);
    else config.gitSyncSeconds = seconds;
  }
  const sampleData = readOptional(env, 'CW_SAMPLE_DATA');
  if (sampleData !== undefined) {
    if (sampleData === 'on' || sampleData === 'off') config.sampleData = sampleData === 'on';
    else problems.push(`CW_SAMPLE_DATA is "${sampleData}"; set it to on or off.`);
  }
  const clickhouse = readClickHouse(env, problems);
  if (clickhouse) config.clickhouse = clickhouse;
  const artifacts = readArtifactSettings(env);
  problems.push(...artifacts.problems);
  if (artifacts.settings) config.artifacts = artifacts.settings;
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
