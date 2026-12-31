/**
 * Where flow secrets (${secrets.name}) come from on the server (build plan 23.1): the mounted folder, HashiCorp
 * Vault's key/value store, or AWS Secrets Manager. Values are read only in the process that runs the step, when the
 * step needs them.
 */
import { readFile } from 'node:fs/promises';
import { EngineError, FolderSecretProvider, type SecretProvider } from '@chainwright/engine';
import { AwsSecretsManagerProvider, type AwsSecretsSettings } from './aws-secrets.js';

/** One key/value (version 2) secret in Vault holds every flow secret, one field per secret name. */
export interface VaultSettings {
  /** For example https://vault.example.com:8200. */
  address: string;
  /** A token, or a file holding one (as Vault Agent writes it; read again for every lookup). */
  token?: string;
  tokenFile?: string;
  /** The key/value engine's mount, default `secret`. */
  mount: string;
  /** The secret's path inside the mount, default `chainwright`. */
  path: string;
  /** Vault Enterprise namespace, if any. */
  namespace?: string;
}

export type SecretSettings =
  | { provider: 'folder'; dir: string }
  | { provider: 'vault'; vault: VaultSettings }
  | { provider: 'aws'; aws: AwsSecretsSettings };

export const SECRET_PROVIDERS = ['folder', 'vault', 'aws'] as const;

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

/**
 * Reads CW_SECRETS_PROVIDER and its settings. Without CW_SECRETS_PROVIDER, the folder in CW_SECRETS_DIR is used when
 * set, and there are no secrets otherwise. Problems are added to `problems` in plain words.
 */
export function readSecretSettings(env: Env, problems: string[]): SecretSettings | undefined {
  const provider = read(env, 'CW_SECRETS_PROVIDER') ?? (read(env, 'CW_SECRETS_DIR') !== undefined ? 'folder' : undefined);
  if (provider === undefined) return undefined;
  if (provider === 'folder') {
    const dir = read(env, 'CW_SECRETS_DIR');
    if (dir === undefined) {
      problems.push('CW_SECRETS_PROVIDER is folder, but CW_SECRETS_DIR is not set. Set it to the folder with one file per secret.');
      return undefined;
    }
    return { provider: 'folder', dir };
  }
  if (provider === 'vault') {
    const address = read(env, 'CW_VAULT_ADDR');
    if (address === undefined) problems.push('CW_SECRETS_PROVIDER is vault, but CW_VAULT_ADDR is not set. Set it to Vault\'s address, for example https://vault.example.com:8200.');
    else if (!/^https?:\/\/[^\s/@]+(\/|$)/.test(address)) problems.push(`CW_VAULT_ADDR is "${address}"; set it to an http:// or https:// address without a user name or password.`);
    const token = read(env, 'CW_VAULT_TOKEN');
    const tokenFile = read(env, 'CW_VAULT_TOKEN_FILE');
    if (token === undefined && tokenFile === undefined) {
      problems.push('CW_SECRETS_PROVIDER is vault, but neither CW_VAULT_TOKEN nor CW_VAULT_TOKEN_FILE is set. Set one to a token that may read the secret.');
    } else if (token !== undefined && tokenFile !== undefined) {
      problems.push('Both CW_VAULT_TOKEN and CW_VAULT_TOKEN_FILE are set. Set only one.');
    }
    const mount = (read(env, 'CW_VAULT_MOUNT') ?? 'secret').replace(/^\/+|\/+$/g, '');
    const path = (read(env, 'CW_VAULT_PATH') ?? 'chainwright').replace(/^\/+|\/+$/g, '');
    for (const [name, value] of [['CW_VAULT_MOUNT', mount], ['CW_VAULT_PATH', path]] as const) {
      if (value === '' || value.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        problems.push(`${name} is "${value}"; set it to a path such as secret or teams/payments, without empty parts, "." or "..".`);
      }
    }
    if (address === undefined) return undefined;
    const vault: VaultSettings = { address: address.replace(/\/+$/, ''), mount, path };
    if (token !== undefined) vault.token = token;
    else if (tokenFile !== undefined) vault.tokenFile = tokenFile;
    const namespace = read(env, 'CW_VAULT_NAMESPACE');
    if (namespace !== undefined) vault.namespace = namespace;
    return { provider: 'vault', vault };
  }
  if (provider === 'aws') {
    const region = read(env, 'CW_AWS_REGION') ?? read(env, 'AWS_REGION');
    if (region === undefined) problems.push('CW_SECRETS_PROVIDER is aws, but neither CW_AWS_REGION nor AWS_REGION is set. Set one to the secret\'s region, for example eu-west-1.');
    else if (!/^[a-z]{2}(-[a-z0-9]+)+-\d+$/.test(region)) problems.push(`The AWS region is "${region}"; set CW_AWS_REGION to a region name such as eu-west-1.`);
    const secretId = read(env, 'CW_AWS_SECRET_ID') ?? 'chainwright';
    const endpoint = read(env, 'CW_AWS_SECRETS_ENDPOINT');
    if (endpoint !== undefined && !/^https?:\/\/[^\s/@]+(\/|$)/.test(endpoint)) {
      problems.push(`CW_AWS_SECRETS_ENDPOINT is "${endpoint}"; set it to an http:// or https:// address without a user name or password, or leave it unset.`);
    }
    if (region === undefined) return undefined;
    return { provider: 'aws', aws: { secretId, region, ...(endpoint !== undefined ? { endpoint } : {}) } };
  }
  problems.push(`CW_SECRETS_PROVIDER is "${provider}"; set it to ${SECRET_PROVIDERS.join(', ')}, or leave it unset to use CW_SECRETS_DIR.`);
  return undefined;
}

/** The provider for these settings. */
export function secretProviderFrom(settings: SecretSettings): SecretProvider {
  switch (settings.provider) {
    case 'folder':
      return new FolderSecretProvider(settings.dir);
    case 'vault':
      return new VaultSecretProvider(settings.vault);
    case 'aws':
      return new AwsSecretsManagerProvider(settings.aws);
  }
}

/** Where secrets come from, for the startup log. Never includes a token. */
export function describeSecretSettings(settings: SecretSettings): string {
  switch (settings.provider) {
    case 'folder':
      return `the folder ${settings.dir}`;
    case 'vault':
      return `Vault at ${settings.vault.address}, secret ${settings.vault.mount}/${settings.vault.path}${settings.vault.namespace ? ` in namespace ${settings.vault.namespace}` : ''}`;
    case 'aws':
      return `AWS Secrets Manager in ${settings.aws.region}, secret ${settings.aws.secretId}${settings.aws.endpoint ? ` at ${settings.aws.endpoint}` : ''}`;
  }
}

/** Reads flow secrets from one key/value (version 2) secret in Vault, over its HTTP API. */
export class VaultSecretProvider implements SecretProvider {
  constructor(
    private readonly settings: VaultSettings,
    private readonly timeoutMs = 10_000,
  ) {}

  private get where(): string {
    return `${this.settings.mount}/${this.settings.path}`;
  }

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    if (names.length === 0) return {};
    const { address, mount, path, namespace } = this.settings;
    const token = await this.token();
    const url = `${address}/v1/${mount.split('/').map(encodeURIComponent).join('/')}/data/${path.split('/').map(encodeURIComponent).join('/')}`;
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { 'x-vault-token': token, ...(namespace ? { 'x-vault-namespace': namespace } : {}) },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new EngineError(`Cannot reach Vault at ${address} (${(e as Error).message}). Check CW_VAULT_ADDR and that this worker can reach it.`);
    }
    // No secret at the path yet: every name is missing, and the step says how to add it.
    if (res.status === 404) return {};
    if (res.status === 401 || res.status === 403) {
      throw new EngineError(`Vault refused to read ${this.where} (${res.status}). Check that the token is valid and that its policy allows "read" on ${mount}/data/${path}.`);
    }
    if (!res.ok) throw new EngineError(`Vault answered ${res.status} when reading ${this.where}. Check Vault's state (for example, that it is unsealed).`);
    let data: unknown;
    try {
      data = ((await res.json()) as { data?: { data?: unknown } }).data?.data;
    } catch {
      throw new EngineError(`Vault's answer for ${this.where} was not JSON. Check that ${mount} is a key/value (version 2) engine.`);
    }
    if (data === null || typeof data !== 'object') {
      throw new EngineError(`Vault's answer for ${this.where} has no data. Check that ${mount} is a key/value (version 2) engine.`);
    }
    const out: Record<string, string> = {};
    for (const name of new Set(names)) {
      const value = (data as Record<string, unknown>)[name];
      if (typeof value === 'string' && value !== '') out[name] = value;
      else if (typeof value === 'number' || typeof value === 'boolean') out[name] = String(value);
    }
    return out;
  }

  missingHint(name: string): string {
    return `Add the key "${name}" to the ${this.where} secret in Vault, for example: vault kv patch -mount=${this.settings.mount} ${this.settings.path} ${name}=...`;
  }

  private async token(): Promise<string> {
    if (this.settings.token !== undefined) return this.settings.token;
    const file = this.settings.tokenFile as string;
    let token: string;
    try {
      token = (await readFile(file, 'utf8')).trim();
    } catch (e) {
      throw new EngineError(`Cannot read the Vault token file ${file} (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}). Check CW_VAULT_TOKEN_FILE and its permissions.`);
    }
    if (token === '') throw new EngineError(`The Vault token file ${file} is empty. Check that Vault Agent (or whatever writes it) is running.`);
    return token;
  }
}
