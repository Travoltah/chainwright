import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXIT, main, secretsFromEnv, type Io } from './main.js';

const repoRoot = resolve(fileURLToPath(import.meta.url), '../../../..');

function fakeIo(cwd: string, env: Record<string, string> = {}): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env, cwd, color: false };
}

let dir = '';
let server: Server;
let baseUrl = '';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-cli-'));
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 1, pin: req.headers['x-pin'] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

describe('cw', () => {
  it('prints help and version', async () => {
    const io = fakeIo(dir);
    assert.equal(await main([], io), EXIT.ok);
    assert.match(io.lines.join('\n'), /cw validate/);
    assert.equal(await main(['--version'], io), EXIT.ok);
    assert.equal(await main(['nope'], io), EXIT.usage);
  });

  it('validates the example flows shipped in the repo', async () => {
    const io = fakeIo(repoRoot);
    const code = await main(['validate', 'examples/flows'], io);
    assert.equal(code, EXIT.ok, io.lines.join('\n'));
    assert.match(io.lines.at(-1) ?? '', /0 error\(s\)/);
  });

  it('reports errors with file and line', async () => {
    await writeFile(join(dir, 'bad.flow.yaml'), 'flow: Bad\nid: bad\nsteps:\n  - id: a\n    channel: db\n');
    const io = fakeIo(dir);
    assert.equal(await main(['validate', 'bad.flow.yaml'], io), EXIT.failed);
    assert.ok(io.lines.some((l) => l.includes('bad.flow.yaml:4') && l.includes('needs an intent')), io.lines.join('\n'));
  });

  it('runs a flow with an env file, secrets and a JUnit report', async () => {
    await writeFile(
      join(dir, 'ok.flow.yaml'),
      [
        'flow: CLI run',
        'id: cli.run',
        'steps:',
        '  - id: get',
        '    channel: api',
        '    request:',
        '      url: "${env.api}/thing"',
        '      headers: { X-Pin: "${secrets.pin}" }',
        '    assert: { status: 200, body.id: 1 }',
      ].join('\n'),
    );
    await writeFile(join(dir, 'staging.yaml'), `env:\n  api: ${baseUrl}\n`);
    const io = fakeIo(dir, { CW_SECRET_PIN: '9876' });
    const code = await main(['run', 'ok.flow.yaml', '--env-file', 'staging.yaml', '--junit', 'out.xml'], io);
    assert.equal(code, EXIT.ok, [...io.lines, ...io.errors].join('\n'));
    assert.match(io.lines.join('\n'), /Run passed: 1 passed/);
    const junit = await readFile(join(dir, 'out.xml'), 'utf8');
    assert.match(junit, /tests="1" failures="0"/);
    assert.ok(!junit.includes('9876'));
  });

  it('rejects environment files with unknown sections or passwords', async () => {
    await writeFile(join(dir, 'typo.yaml'), 'envs:\n  api: x\n');
    await writeFile(
      join(dir, 'pw.yaml'),
      'databases:\n  default: { host: h, database: d, user: u, password: hunter2 }\n',
    );
    const io = fakeIo(dir);
    assert.equal(await main(['run', 'ok.flow.yaml', '--env-file', 'typo.yaml'], io), EXIT.usage);
    assert.match(io.errors.at(-1) ?? '', /unknown section "envs"/);
    assert.equal(await main(['run', 'ok.flow.yaml', '--env-file', 'pw.yaml'], io), EXIT.usage);
    assert.match(io.errors.at(-1) ?? '', /do not put the password in the file/);
  });

  it('reports a database step without a configured connection', async () => {
    await writeFile(join(dir, 'db.flow.yaml'), 'flow: D\nid: d\nsteps:\n  - { id: q, channel: db, query: SELECT 1 }\n');
    const io = fakeIo(dir);
    assert.equal(await main(['run', 'db.flow.yaml'], io), EXIT.failed);
    assert.match(io.lines.join('\n'), /No database connection named "default"/);
  });

  it('returns the incomplete code for plain-English steps', async () => {
    await writeFile(join(dir, 'intent.flow.yaml'), 'flow: I\nid: i\nsteps:\n  - id: a\n    channel: web\n    intent: Open the portal\n');
    const io = fakeIo(dir);
    assert.equal(await main(['run', 'intent.flow.yaml'], io), EXIT.incomplete);
  });

  it('rejects bad options as usage errors', async () => {
    const io = fakeIo(dir);
    assert.equal(await main(['run'], io), EXIT.usage);
    assert.equal(await main(['run', 'ok.flow.yaml', '--junit'], io), EXIT.usage);
    assert.equal(await main(['run', 'missing.flow.yaml'], io), EXIT.usage);
  });

  it('maps CW_SECRET_ variables to secret names', () => {
    assert.deepEqual(secretsFromEnv({ CW_SECRET_PIN: '1', CW_SECRET_API_KEY: '2', OTHER: '3', CW_SECRET_: 'x' }), {
      pin: '1',
      api_key: '2',
    });
  });
});
