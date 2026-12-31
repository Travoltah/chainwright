import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FolderSecretProvider } from '@chainwright/engine';
import { AwsSecretsManagerProvider } from './aws-secrets.js';
import { describeSecretSettings, readSecretSettings, secretProviderFrom, VaultSecretProvider, type VaultSettings } from './secret-providers.js';
import { startSecretsManagerStandIn, type SecretsManagerStandIn } from './testing.js';

const TOKEN = 'vault-token-for-tests-only';

describe('secret settings', () => {
  const read = (env: Record<string, string>) => {
    const problems: string[] = [];
    return { settings: readSecretSettings(env, problems), problems };
  };

  it('uses the folder in CW_SECRETS_DIR when no provider is named, and nothing without one', () => {
    assert.deepEqual(read({ CW_SECRETS_DIR: '/run/secrets' }), { settings: { provider: 'folder', dir: '/run/secrets' }, problems: [] });
    assert.deepEqual(read({}), { settings: undefined, problems: [] });
  });

  it('reads Vault settings with their defaults', () => {
    assert.deepEqual(read({ CW_SECRETS_PROVIDER: 'vault', CW_VAULT_ADDR: 'https://vault.example.com:8200/', CW_VAULT_TOKEN: TOKEN }), {
      settings: { provider: 'vault', vault: { address: 'https://vault.example.com:8200', token: TOKEN, mount: 'secret', path: 'chainwright' } },
      problems: [],
    });
    const { settings } = read({
      CW_SECRETS_PROVIDER: 'vault',
      CW_VAULT_ADDR: 'http://vault:8200',
      CW_VAULT_TOKEN_FILE: '/vault/token',
      CW_VAULT_MOUNT: '/kv/',
      CW_VAULT_PATH: 'teams/payments',
      CW_VAULT_NAMESPACE: 'qa',
      CW_SECRETS_DIR: '/ignored',
    });
    assert.deepEqual(settings, { provider: 'vault', vault: { address: 'http://vault:8200', tokenFile: '/vault/token', mount: 'kv', path: 'teams/payments', namespace: 'qa' } });
  });

  it('says what is missing or wrong, in plain words', () => {
    assert.match(read({ CW_SECRETS_PROVIDER: 'vault' }).problems.join('\n'), /CW_VAULT_ADDR is not set[\s\S]*neither CW_VAULT_TOKEN nor CW_VAULT_TOKEN_FILE is set/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'vault', CW_VAULT_ADDR: ['https://root', 'pw@vault'].join(':'), CW_VAULT_TOKEN: 'x' }).problems[0] ?? '', /without a user name or password/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'vault', CW_VAULT_ADDR: 'http://vault', CW_VAULT_TOKEN: 'x', CW_VAULT_TOKEN_FILE: '/t' }).problems[0] ?? '', /Set only one/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'vault', CW_VAULT_ADDR: 'http://vault', CW_VAULT_TOKEN: 'x', CW_VAULT_PATH: 'a/../b' }).problems[0] ?? '', /CW_VAULT_PATH is "a\/..\/b"/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'folder' }).problems[0] ?? '', /CW_SECRETS_DIR is not set/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'vaults' }).problems[0] ?? '', /CW_SECRETS_PROVIDER is "vaults"; set it to folder, vault, aws/);
  });

  it('reads AWS Secrets Manager settings, with the region from AWS_REGION when CW_AWS_REGION is unset', () => {
    assert.deepEqual(read({ CW_SECRETS_PROVIDER: 'aws', AWS_REGION: 'eu-west-1' }), {
      settings: { provider: 'aws', aws: { secretId: 'chainwright', region: 'eu-west-1' } },
      problems: [],
    });
    const { settings } = read({ CW_SECRETS_PROVIDER: 'aws', AWS_REGION: 'eu-west-1', CW_AWS_REGION: 'us-gov-west-1', CW_AWS_SECRET_ID: 'teams/payments', CW_AWS_SECRETS_ENDPOINT: 'https://vpce-1.secretsmanager.example' });
    assert.deepEqual(settings, { provider: 'aws', aws: { secretId: 'teams/payments', region: 'us-gov-west-1', endpoint: 'https://vpce-1.secretsmanager.example' } });
    assert.match(read({ CW_SECRETS_PROVIDER: 'aws' }).problems[0] ?? '', /neither CW_AWS_REGION nor AWS_REGION is set/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'aws', CW_AWS_REGION: 'Ireland' }).problems[0] ?? '', /The AWS region is "Ireland"/);
    assert.match(read({ CW_SECRETS_PROVIDER: 'aws', CW_AWS_REGION: 'eu-west-1', CW_AWS_SECRETS_ENDPOINT: 'vpce-1' }).problems[0] ?? '', /CW_AWS_SECRETS_ENDPOINT is "vpce-1"/);
  });

  it('describes where secrets come from without the token', () => {
    const vault = { provider: 'vault', vault: { address: 'http://vault:8200', token: TOKEN, mount: 'secret', path: 'chainwright' } } as const;
    assert.equal(describeSecretSettings(vault), 'Vault at http://vault:8200, secret secret/chainwright');
    assert.ok(secretProviderFrom(vault) instanceof VaultSecretProvider);
    assert.ok(secretProviderFrom({ provider: 'folder', dir: '/s' }) instanceof FolderSecretProvider);
    const aws = { provider: 'aws', aws: { secretId: 'chainwright', region: 'eu-west-1' } } as const;
    assert.equal(describeSecretSettings(aws), 'AWS Secrets Manager in eu-west-1, secret chainwright');
    assert.ok(secretProviderFrom(aws) instanceof AwsSecretsManagerProvider);
  });
});

describe('VaultSecretProvider against a stand-in Vault', () => {
  let server: Server;
  let address = '';
  let dir = '';
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  let answer: { status: number; body: unknown } = { status: 200, body: {} };

  before(async () => {
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      res.statusCode = answer.status;
      res.setHeader('content-type', 'application/json');
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = await mkdtemp(join(tmpdir(), 'cw-vault-'));
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const vault = (more: Partial<VaultSettings> = {}) => new VaultSecretProvider({ address, token: TOKEN, mount: 'secret', path: 'chainwright', ...more });

  it('reads the asked names from one key/value secret, with the token in a header', async () => {
    answer = { status: 200, body: { data: { data: { login_pin: '4321', api_key: 'k-1', retries: 3, other: 'not asked' }, metadata: { version: 2 } } } };
    seen.length = 0;
    assert.deepEqual(await vault().resolve(['login_pin', 'retries', 'missing', 'login_pin']), { login_pin: '4321', retries: '3' });
    assert.equal(seen.length, 1, 'one request for all names');
    assert.equal(seen[0]?.url, '/v1/secret/data/chainwright');
    assert.equal(seen[0]?.headers['x-vault-token'], TOKEN);
    assert.equal(seen[0]?.headers['x-vault-namespace'], undefined);
  });

  it('asks nothing when a flow uses no secrets', async () => {
    seen.length = 0;
    assert.deepEqual(await vault().resolve([]), {});
    assert.equal(seen.length, 0);
  });

  it('uses nested mounts and paths, the namespace, and a token file read for each lookup', async () => {
    answer = { status: 200, body: { data: { data: { pin: '1' } } } };
    const file = join(dir, 'token');
    await writeFile(file, 'first-token\n');
    const provider = new VaultSecretProvider({ address, tokenFile: file, mount: 'kv/team a', path: 'apps/payments', namespace: 'qa' });
    seen.length = 0;
    await provider.resolve(['pin']);
    await writeFile(file, 'renewed-token\n');
    await provider.resolve(['pin']);
    assert.deepEqual(seen.map((s) => [s.url, s.headers['x-vault-token'], s.headers['x-vault-namespace']]), [
      ['/v1/kv/team%20a/data/apps/payments', 'first-token', 'qa'],
      ['/v1/kv/team%20a/data/apps/payments', 'renewed-token', 'qa'],
    ]);
  });

  it('treats a missing secret as missing names, with a hint naming the Vault path', async () => {
    answer = { status: 404, body: { errors: [] } };
    assert.deepEqual(await vault().resolve(['login_pin']), {});
    assert.equal(vault().missingHint('login_pin'), 'Add the key "login_pin" to the secret/chainwright secret in Vault, for example: vault kv patch -mount=secret chainwright login_pin=...');
  });

  it('explains refusals and other failures without the token', async () => {
    answer = { status: 403, body: { errors: ['permission denied'] } };
    await assert.rejects(vault().resolve(['x']), (e: Error) => /Vault refused to read secret\/chainwright \(403\)\. Check that the token is valid and that its policy allows "read" on secret\/data\/chainwright/.test(e.message) && !e.message.includes(TOKEN));
    answer = { status: 503, body: { errors: ['Vault is sealed'] } };
    await assert.rejects(vault().resolve(['x']), /Vault answered 503 when reading secret\/chainwright\. Check Vault's state/);
    answer = { status: 200, body: { data: { keys: ['a'] } } };
    await assert.rejects(vault().resolve(['x']), /has no data\. Check that secret is a key\/value \(version 2\) engine/);
    await assert.rejects(new VaultSecretProvider({ address: 'http://127.0.0.1:1', token: TOKEN, mount: 'secret', path: 'chainwright' }).resolve(['x']), /Cannot reach Vault at http:\/\/127\.0\.0\.1:1/);
    await assert.rejects(vault({ token: undefined, tokenFile: join(dir, 'none') } as Partial<VaultSettings>).resolve(['x']), /Cannot read the Vault token file .*none \(ENOENT\)/);
  });
});

describe('AwsSecretsManagerProvider against a stand-in Secrets Manager', () => {
  let standIn: SecretsManagerStandIn;

  before(async () => {
    standIn = await startSecretsManagerStandIn({
      chainwright: JSON.stringify({ login_pin: '4321', retries: 3, other: 'not asked' }),
      'not-json': 'just text',
    });
  });

  after(async () => standIn.close());

  const aws = (secretId = 'chainwright', credentials: SecretsManagerStandIn['credentials'] | undefined = standIn.credentials) =>
    new AwsSecretsManagerProvider({ secretId, region: 'eu-west-1', endpoint: standIn.endpoint }, credentials);

  it('reads the asked names from one JSON secret, with a signed request', async () => {
    standIn.requests.length = 0;
    assert.deepEqual(await aws().resolve(['login_pin', 'retries', 'missing', 'login_pin']), { login_pin: '4321', retries: '3' });
    assert.equal(standIn.requests.length, 1, 'one request for all names');
    assert.equal(standIn.requests[0]?.secretId, 'chainwright');
    assert.match(standIn.requests[0]?.scope ?? '', /^\d{8}\/eu-west-1\/secretsmanager\/aws4_request$/);
  });

  it("uses the SDK's usual credentials, such as AWS_ACCESS_KEY_ID in the environment", async () => {
    const saved = { id: process.env['AWS_ACCESS_KEY_ID'], key: process.env['AWS_SECRET_ACCESS_KEY'] };
    process.env['AWS_ACCESS_KEY_ID'] = standIn.credentials.accessKeyId;
    process.env['AWS_SECRET_ACCESS_KEY'] = standIn.credentials.secretAccessKey;
    try {
      assert.deepEqual(await aws('chainwright', undefined).resolve(['login_pin']), { login_pin: '4321' });
    } finally {
      for (const [name, value] of [['AWS_ACCESS_KEY_ID', saved.id], ['AWS_SECRET_ACCESS_KEY', saved.key]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('asks nothing when a flow uses no secrets', async () => {
    standIn.requests.length = 0;
    assert.deepEqual(await aws().resolve([]), {});
    assert.equal(standIn.requests.length, 0);
  });

  it('treats a missing secret as missing names, with a hint naming the secret', async () => {
    assert.deepEqual(await aws('not-there').resolve(['login_pin']), {});
    assert.equal(aws().missingHint('login_pin'), 'Add the key "login_pin" to the secret "chainwright" in AWS Secrets Manager (eu-west-1); its value is JSON with one key per secret name.');
  });

  it('explains refused signatures, values that are not JSON, and an unreachable endpoint', async () => {
    await assert.rejects(aws('chainwright', { ...standIn.credentials, secretAccessKey: 'wrong' }).resolve(['x']), (e: Error) =>
      /AWS refused to read the secret "chainwright" in AWS Secrets Manager \(eu-west-1\) \(InvalidSignatureException\)\. Check the credentials/.test(e.message) && !e.message.includes('wrong'));
    await assert.rejects(aws('not-json').resolve(['x']), /The secret "not-json" .* is not a JSON object\. Store it as key\/value pairs/);
    const unreachable = new AwsSecretsManagerProvider({ secretId: 'chainwright', region: 'eu-west-1', endpoint: 'http://127.0.0.1:1' }, standIn.credentials);
    await assert.rejects(unreachable.resolve(['x']), /Cannot reach Secrets Manager at http:\/\/127\.0\.0\.1:1 .*Check CW_AWS_REGION and CW_AWS_SECRETS_ENDPOINT/);
  });
});
