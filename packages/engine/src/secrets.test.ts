import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseFlow } from '@chainwright/flow-schema';
import { RunContext } from './context.js';
import { EnvSecretProvider, FolderSecretProvider, secretNamesIn } from './secrets.js';

describe('secret providers', () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-secrets-'));
    await writeFile(join(dir, 'login_pin'), '4321\n');
    await writeFile(join(dir, 'api_token'), 'line one\nline two');
    await writeFile(join(dir, 'empty'), '');
    await mkdir(join(dir, 'folder'));
    await writeFile(join(dir, '..secret-outside'), 'nope');
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads one file per secret, dropping one trailing line break', async () => {
    const provider = new FolderSecretProvider(dir);
    assert.deepEqual(await provider.resolve(['login_pin', 'api_token']), { login_pin: '4321', api_token: 'line one\nline two' });
  });

  it('leaves out missing, empty, folder and unsafe names', async () => {
    const provider = new FolderSecretProvider(dir);
    assert.deepEqual(await provider.resolve(['missing', 'empty', 'folder', '../etc/passwd', '..secret-outside']), {});
  });

  it('says how to add a missing secret', () => {
    assert.match(new FolderSecretProvider('/run/secrets').missingHint('login_pin'), /file named "login_pin" .*\(\/run\/secrets\)/);
    assert.equal(new EnvSecretProvider({}).missingHint('login_pin'), 'Set the CW_SECRET_LOGIN_PIN environment variable.');
  });

  it('reads CW_SECRET_ variables for the names asked for', async () => {
    const provider = new EnvSecretProvider({ CW_SECRET_LOGIN_PIN: '1111', CW_SECRET_OTHER: 'x', CW_SECRET_EMPTY: '' });
    assert.deepEqual(await provider.resolve(['login_pin', 'empty', 'missing']), { login_pin: '1111' });
  });

  it('finds the secrets a flow refers to', () => {
    const { flow } = parseFlow(`flow: F
id: f
steps:
  - id: a
    channel: api
    request:
      url: "https://x/\${secrets.api_token}"
      headers: { X-Pin: "\${ secrets.login_pin }" }
  - id: b
    channel: api
    request: { url: "https://x/\${secrets.api_token}" }
`);
    assert.ok(flow);
    assert.deepEqual(secretNamesIn(flow), ['api_token', 'login_pin']);
  });

  it('explains a missing secret with the provider hint', () => {
    const ctx = new RunContext({}, { known: 'value' }, {}, {}, (name) => `Add ${name}.`);
    assert.equal(ctx.resolve(['secrets', 'known']), 'value');
    assert.throws(() => ctx.resolve(['secrets', 'pin']), /Secret "pin" is not set\. Add pin\./);
    assert.throws(() => new RunContext().resolve(['secrets', 'pin']), /Set the CW_SECRET_PIN environment variable/);
  });
});
