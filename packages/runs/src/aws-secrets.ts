/**
 * Flow secrets from AWS Secrets Manager (build plan 23.1b): one secret whose value is JSON, one key per secret name,
 * read with the AWS SDK's usual credentials (environment, IAM role for the service account, instance profile, ...).
 */
import { GetSecretValueCommand, SecretsManagerClient, type SecretsManagerClientConfig } from '@aws-sdk/client-secrets-manager';
import { EngineError, type SecretProvider } from '@chainwright/engine';

export interface AwsSecretsSettings {
  /** The secret's name or ARN, default `chainwright`. */
  secretId: string;
  region: string;
  /** Another address for Secrets Manager, such as a VPC endpoint or a stand-in for tests. */
  endpoint?: string;
}

/** Error names that mean the credentials were refused, rather than the secret being unusable. */
const REFUSED = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'IncompleteSignature',
  'ExpiredTokenException',
  'InvalidClientTokenId',
  'MissingAuthenticationToken',
]);

export class AwsSecretsManagerProvider implements SecretProvider {
  private readonly client: SecretsManagerClient;

  constructor(
    private readonly settings: AwsSecretsSettings,
    /** Leave out to use the SDK's usual credential chain; tests pass their own. */
    credentials?: SecretsManagerClientConfig['credentials'],
    timeoutMs = 10_000,
  ) {
    this.client = new SecretsManagerClient({
      region: settings.region,
      ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
      ...(credentials ? { credentials } : {}),
      requestHandler: { requestTimeout: timeoutMs, connectionTimeout: timeoutMs },
    });
  }

  private get where(): string {
    return `"${this.settings.secretId}" in AWS Secrets Manager (${this.settings.region})`;
  }

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    if (names.length === 0) return {};
    let text: string | undefined;
    try {
      const out = await this.client.send(new GetSecretValueCommand({ SecretId: this.settings.secretId }));
      text = out.SecretString;
      if (text === undefined) {
        throw new EngineError(`The secret ${this.where} holds binary data. Store it as text: JSON with one key per secret name.`);
      }
    } catch (e) {
      if (e instanceof EngineError) throw e;
      const err = e as Error & { $metadata?: { httpStatusCode?: number } };
      // No such secret yet: every name is missing, and the step says how to add it.
      if (err.name === 'ResourceNotFoundException') return {};
      if (REFUSED.has(err.name)) {
        throw new EngineError(`AWS refused to read the secret ${this.where} (${err.name}). Check the credentials, and that their policy allows secretsmanager:GetSecretValue on it (and kms:Decrypt on its key, if it has its own).`);
      }
      if (err.name === 'CredentialsProviderError') {
        throw new EngineError(`No AWS credentials were found to read the secret ${this.where}. Give this process credentials the usual AWS way: an IAM role for its service account or instance, or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.`);
      }
      if (err.name === 'DecryptionFailure') {
        throw new EngineError(`AWS could not decrypt the secret ${this.where}. Check that the credentials may use its KMS key (kms:Decrypt).`);
      }
      if (err.$metadata?.httpStatusCode !== undefined) {
        throw new EngineError(`Secrets Manager answered ${err.name} when reading ${this.where}: ${err.message}`);
      }
      const at = this.settings.endpoint ?? `the ${this.settings.region} region`;
      throw new EngineError(`Cannot reach Secrets Manager at ${at} (${err.message}). Check CW_AWS_REGION${this.settings.endpoint ? ' and CW_AWS_SECRETS_ENDPOINT' : ''} and that this process can reach it.`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new EngineError(`The secret ${this.where} is not a JSON object. Store it as key/value pairs, one key per secret name, for example {"login_pin": "..."}.`);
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
    return `Add the key "${name}" to the secret ${this.where}; its value is JSON with one key per secret name.`;
  }
}
