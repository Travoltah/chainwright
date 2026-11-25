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

  it('runs a flow once per row of a CSV dataset next to the flow file', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'flows', 'datasets'), { recursive: true });
    await writeFile(
      join(dir, 'flows', 'per-row.flow.yaml'),
      [
        'flow: Per row',
        'id: cli.rows',
        'data: datasets/users.csv',
        'steps:',
        '  - id: get',
        '    channel: api',
        '    request: { url: "${env.api}/users/${data.id}" }',
        '    assert: { status: 200, body.id: "${data.expected}" }',
      ].join('\n'),
    );
    await writeFile(join(dir, 'flows', 'datasets', 'users.csv'), '_label,id,expected\nFirst user,1,1\nWrong expectation,1,2\n');
    await writeFile(join(dir, 'staging.yaml'), `env:\n  api: ${baseUrl}\n`);

    const io = fakeIo(dir);
    const code = await main(['run', 'flows/per-row.flow.yaml', '--env-file', 'staging.yaml', '--junit', 'rows.xml'], io);
    const out = io.lines.join('\n');
    assert.equal(code, EXIT.failed, out);
    assert.match(out, /2 data row\(s\)/);
    assert.match(out, /Row 1: First user\n  ✓ get/);
    assert.match(out, /Row 2: Wrong expectation\n  ✗ get/);
    assert.match(out, /Run failed: 1 of 2 row\(s\) passed, 1 failed/);
    assert.match(out, /--row 2/);
    assert.match(await readFile(join(dir, 'rows.xml'), 'utf8'), /<testsuite name="Per row \[Wrong expectation\]"/);

    const one = fakeIo(dir);
    assert.equal(await main(['run', 'flows/per-row.flow.yaml', '--env-file', 'staging.yaml', '--row', '1'], one), EXIT.ok);
    assert.match(one.lines.join('\n'), /1 data row\(s\)[\s\S]*Row 1: First user/);

    const outOfRange = fakeIo(dir);
    assert.equal(await main(['run', 'flows/per-row.flow.yaml', '--row', '9'], outOfRange), EXIT.usage);
    assert.match(outOfRange.errors.join('\n'), /--row 9 is out of range; the dataset has 2 row\(s\)/);
  });

  it('uses --data to swap the dataset and warns about missing columns', async () => {
    await writeFile(join(dir, 'other.yaml'), 'qa:\n  - { id: 1 }\n');
    const io = fakeIo(dir);
    const code = await main(
      ['run', 'flows/per-row.flow.yaml', '--env-file', 'staging.yaml', '--data', 'other.yaml#qa'],
      io,
    );
    assert.equal(code, EXIT.failed);
    assert.match(io.errors.join('\n'), /Row 1 has no "expected"/);
  });

  it('validates dataset files referenced by flows', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'vflows'), { recursive: true });
    await writeFile(
      join(dir, 'vflows', 'a.flow.yaml'),
      'flow: A\nid: a\ndata: missing.csv\nsteps:\n  - { id: s, channel: web, intent: "use ${data.x}" }\n',
    );
    await writeFile(
      join(dir, 'vflows', 'b.flow.yaml'),
      'flow: B\nid: b\ndata: rows.csv\nsteps:\n  - { id: s, channel: web, intent: "use ${data.x}" }\n',
    );
    await writeFile(join(dir, 'vflows', 'rows.csv'), 'x,y\n1,2\n');
    await writeFile(join(dir, 'vflows', 'c.flow.yaml'), 'flow: C\nid: c\ndata: rows.csv\nsteps:\n  - { id: s, channel: web, intent: "use ${data.z}" }\n');
    const io = fakeIo(dir);
    assert.equal(await main(['validate', 'vflows'], io), EXIT.failed);
    const out = io.lines.join('\n');
    assert.match(out, /a\.flow\.yaml:3 {2}error {4}data: Dataset file not found: missing\.csv/);
    assert.match(out, /✓ vflows[\\/]b\.flow\.yaml/);
    assert.match(out, /c\.flow\.yaml:3 {2}warning {2}data: Row 1 has no "z"/);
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
