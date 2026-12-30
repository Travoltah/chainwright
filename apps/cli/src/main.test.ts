import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CompileResult } from '@chainwright/author';
import { chromiumInstalled } from '@chainwright/engine';
import { agentApp, k6Installed, startAppiumStandIn } from '@chainwright/engine/testing';
import { EXIT, main, secretsFromEnv, type Io } from './main.js';

const browserInstalled = await chromiumInstalled();
const repoRoot = resolve(fileURLToPath(import.meta.url), '../../../..');

function fakeIo(cwd: string, env: Record<string, string> = {}): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env, cwd, color: false };
}

let dir = '';
let server: Server;
let baseUrl = '';
/** Requests to /agent/<key>/<ms> being answered now, and the most there were at once. */
let agentsBusy = 0;
let mostAgentsBusy = 0;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-cli-'));
  server = createServer((req, res) => {
    // /slow/<ms> answers after a delay, for rows that run at the same time.
    const delay = Number(/^\/slow\/(\d+)$/.exec(req.url ?? '')?.[1] ?? 0);
    // /agent/<key>/<ms> does the same, counting how many are being answered at once (pools).
    const agent = /^\/agent\/[^/]+\/(\d+)$/.exec(req.url ?? '');
    if (agent) {
      agentsBusy++;
      mostAgentsBusy = Math.max(mostAgentsBusy, agentsBusy);
      setTimeout(() => {
        agentsBusy--;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }, Number(agent[1]));
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 1, pin: req.headers['x-pin'] }));
    }, delay);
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

  it("runs a mobile step against the Appium server named in the environment file's mobile: section (ADR 0061)", async () => {
    const appium = await startAppiumStandIn(agentApp());
    try {
      await writeFile(join(dir, 'mobile.yaml'), ['mobile:', `  server: ${appium.url}`, '  app: /builds/agent.apk', '  actionTimeout: 1s'].join('\n'));
      await writeFile(
        join(dir, 'mobile.flow.yaml'),
        [
          'flow: M',
          'id: m',
          'steps:',
          '  - id: sign_in',
          '    channel: mobile',
          '    actions:',
          '      - fill: { target: { placeholder: Agent ID }, value: A-204 }',
          '      - fill: { target: { testId: pin }, value: "${secrets.pin}" }',
          '      - tap: { role: button, name: Log in }',
          '      - expect: { target: { label: Balance }, contains: "12,500" }',
        ].join('\n'),
      );
      const io = fakeIo(dir, { CW_SECRET_PIN: '4321' });
      assert.equal(await main(['run', 'mobile.flow.yaml', '--env-file', 'mobile.yaml'], io), EXIT.ok, io.lines.join('\n'));
      const noSection = fakeIo(dir, { CW_SECRET_PIN: '4321' });
      assert.equal(await main(['run', 'mobile.flow.yaml'], noSection), EXIT.failed);
      assert.match(noSection.lines.join('\n'), /Mobile steps need a mobile: section/);
      await writeFile(join(dir, 'mobile-bad.yaml'), ['mobile:', `  server: ${appium.url}`].join('\n'));
      const bad = fakeIo(dir);
      assert.equal(await main(['run', 'mobile.flow.yaml', '--env-file', 'mobile-bad.yaml'], bad), EXIT.usage);
      assert.match(bad.errors.at(-1) ?? '', /mobile-bad\.yaml: mobile\.app: Name the app/);
    } finally {
      await appium.close();
    }
  });

  it("runs a USSD step against the application named in the environment file's ussd: section", async () => {
    const ussd = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(form.get('text') === '' ? 'CON 1. Balance' : `END Balance for ${form.get('phoneNumber')}: 4500`);
      });
    });
    await new Promise<void>((r) => ussd.listen(0, '127.0.0.1', r));
    try {
      const port = (ussd.address() as AddressInfo).port;
      await writeFile(join(dir, 'ussd.yaml'), ['ussd:', `  url: http://127.0.0.1:${port}/ussd`, '  serviceCode: "*123#"', '  msisdn: "254700000001"'].join('\n'));
      await writeFile(
        join(dir, 'ussd.flow.yaml'),
        ['flow: U', 'id: u', 'steps:', '  - id: dial', '    channel: ussd', '    inputs: ["1"]', '    expect: { finalScreen: "contains:4500" }'].join('\n'),
      );
      const io = fakeIo(dir);
      assert.equal(await main(['run', 'ussd.flow.yaml', '--env-file', 'ussd.yaml'], io), EXIT.ok, io.lines.join('\n'));
      const noSection = fakeIo(dir);
      assert.equal(await main(['run', 'ussd.flow.yaml'], noSection), EXIT.failed);
      assert.match(noSection.lines.join('\n'), /USSD steps need a ussd: section/);
      await writeFile(join(dir, 'ussd-bad.yaml'), ['ussd:', '  serviceCode: "*123#"'].join('\n'));
      const bad = fakeIo(dir);
      assert.equal(await main(['run', 'ussd.flow.yaml', '--env-file', 'ussd-bad.yaml'], bad), EXIT.usage);
      assert.match(bad.errors.at(-1) ?? '', /ussd-bad\.yaml: ussd\.url: /);
    } finally {
      ussd.closeAllConnections();
      ussd.close();
    }
  });

  it("waits for an SMS in the inbox named in the environment file's sms: section", async () => {
    const sent: { from: string; to: string; text: string; receivedAt: string }[] = [];
    const inbox = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer inbox-token') return void res.writeHead(401).end('{}');
      const url = new URL(req.url ?? '/', 'http://inbox');
      const since = Date.parse(url.searchParams.get('since') ?? '1970-01-01T00:00:00Z');
      const messages = sent.filter((m) => m.to === url.searchParams.get('to') && Date.parse(m.receivedAt) >= since).reverse();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ now: new Date().toISOString(), messages }));
    });
    await new Promise<void>((r) => inbox.listen(0, '127.0.0.1', r));
    try {
      const port = (inbox.address() as AddressInfo).port;
      await writeFile(join(dir, 'sms.yaml'), ['sms:', `  inbox: http://127.0.0.1:${port}`, '  tokenSecret: telco_sim_token', '  pollInterval: 50ms'].join('\n'));
      await writeFile(
        join(dir, 'sms.flow.yaml'),
        ['flow: S', 'id: s', 'steps:', '  - id: otp', '    channel: sms', '    waitFor: { to: "254700000001", contains: code, timeout: 3s }', '    extract: { code: "regex:code (\\\\d+)" }'].join('\n'),
      );
      setTimeout(() => sent.push({ from: 'DemoMoney', to: '254700000001', text: 'Your code 4821', receivedAt: new Date().toISOString() }), 200).unref();
      const io = fakeIo(dir, { CW_SECRET_TELCO_SIM_TOKEN: 'inbox-token' });
      assert.equal(await main(['run', 'sms.flow.yaml', '--env-file', 'sms.yaml'], io), EXIT.ok, io.lines.join('\n'));
      const late = fakeIo(dir, { CW_SECRET_TELCO_SIM_TOKEN: 'inbox-token' });
      await writeFile(join(dir, 'sms-short.flow.yaml'), (await readFile(join(dir, 'sms.flow.yaml'), 'utf8')).replace('timeout: 3s', 'timeout: 200ms'));
      assert.equal(await main(['run', 'sms-short.flow.yaml', '--env-file', 'sms.yaml'], late), EXIT.failed);
      assert.match(late.lines.join('\n'), /No SMS to 254700000001 containing "code" arrived within 200ms/);
      await writeFile(join(dir, 'sms-bad.yaml'), ['sms:', '  inbox: telco-sim'].join('\n'));
      const bad = fakeIo(dir);
      assert.equal(await main(['run', 'sms.flow.yaml', '--env-file', 'sms-bad.yaml'], bad), EXIT.usage);
      assert.match(bad.errors.at(-1) ?? '', /sms-bad\.yaml: sms\.inbox: /);
    } finally {
      inbox.closeAllConnections();
      inbox.close();
    }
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

  it('runs rows at the same time with parallelRows, printing each row as one block', async () => {
    await writeFile(
      join(dir, 'flows', 'parallel.flow.yaml'),
      [
        'flow: Parallel rows',
        'id: cli.parallel',
        'data: [ { _label: Slow, ms: 300 }, { _label: Quick, ms: 5 }, { _label: Also quick, ms: 5 } ]',
        'parallelRows: 3',
        'steps:',
        '  - { id: first, channel: api, request: { url: "${env.api}/slow/${data.ms}" }, assert: { status: 200 } }',
        '  - { id: second, channel: api, request: { url: "${env.api}/slow/${data.ms}" }, assert: { status: 200 } }',
      ].join('\n'),
    );
    const io = fakeIo(dir);
    assert.equal(await main(['run', 'flows/parallel.flow.yaml', '--env-file', 'staging.yaml'], io), EXIT.ok, io.lines.join('\n'));
    const out = io.lines.join('\n');
    assert.match(out, /3 data row\(s\), 3 at a time/);
    // The slow row finishes last, and every row's step lines stay under its heading.
    assert.match(out, /Row 2: Quick\n  ✓ first.*\n  ✓ second.*\n  → passed/);
    assert.match(out, /Row 1: Slow\n  ✓ first.*\n  ✓ second.*\n  → passed\n\nRun passed/);

    const one = fakeIo(dir);
    assert.equal(await main(['run', 'flows/parallel.flow.yaml', '--env-file', 'staging.yaml', '--parallel-rows', '1'], one), EXIT.ok);
    assert.doesNotMatch(one.lines.join('\n'), /at a time/);
    assert.ok(one.lines.join('\n').indexOf('Row 1: Slow') < one.lines.join('\n').indexOf('Row 2: Quick'));

    const many = fakeIo(dir);
    await main(['run', 'flows/parallel.flow.yaml', 'flows/per-row.flow.yaml', '--env-file', 'staging.yaml', '--parallel-rows', '2'], many);
    const suiteOut = many.lines.join('\n');
    assert.match(suiteOut, /\] Parallel rows \(.*parallel\.flow\.yaml\) 2 rows at a time/);
    assert.match(suiteOut, /Row 1: Slow\n    ✓ first.*\n    ✓ second.*\n    → passed/);

    const bad = fakeIo(dir);
    assert.equal(await main(['run', 'flows/parallel.flow.yaml', '--parallel-rows', '17'], bad), EXIT.usage);
    assert.match(bad.errors.join('\n'), /--parallel-rows needs a whole number from 1 to 16; got "17"/);
  });

  it('runs flows of a suite at the same time with --parallel-flows, printing each flow as one block', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'pflows'), { recursive: true });
    const flowFile = (id: string, ms: number): string =>
      [
        `flow: ${id}`,
        `id: cli.${id.toLowerCase()}`,
        'steps:',
        `  - { id: first, channel: api, request: { url: "\${env.api}/slow/${ms}" }, assert: { status: 200 } }`,
        `  - { id: second, channel: api, request: { url: "\${env.api}/slow/${ms}" }, assert: { status: 200 } }`,
      ].join('\n');
    await writeFile(join(dir, 'pflows', 'a-slow.flow.yaml'), flowFile('Slow', 300));
    await writeFile(join(dir, 'pflows', 'b-quick.flow.yaml'), flowFile('Quick', 5));

    const io = fakeIo(dir);
    assert.equal(await main(['run', 'pflows', '--env-file', 'staging.yaml', '--parallel-flows', '2'], io), EXIT.ok, io.lines.join('\n'));
    const out = io.lines.join('\n');
    assert.match(out, /Running 2 flow\(s\) .*, 2 at a time/);
    // The quick flow ends first and prints first; each flow's lines stay together under its heading.
    assert.match(out, /\[2\/2\] Quick .*\n  ✓ first.*\n  ✓ second.*\n  → passed.*\n\n\[1\/2\] Slow .*\n  ✓ first.*\n  ✓ second.*\n  → passed/);
    // The summary keeps suite order.
    assert.match(out, /Summary\n.*Slow.*\n.*Quick/);

    const one = fakeIo(dir);
    assert.equal(await main(['run', 'pflows', '--env-file', 'staging.yaml'], one), EXIT.ok);
    assert.doesNotMatch(one.lines.join('\n'), /at a time/);
    assert.ok(one.lines.join('\n').indexOf('Slow') < one.lines.join('\n').indexOf('Quick'));

    const bad = fakeIo(dir);
    assert.equal(await main(['run', 'pflows', '--parallel-flows', '0'], bad), EXIT.usage);
    assert.match(bad.errors.join('\n'), /--parallel-flows needs a whole number from 1 to 16; got "0"/);
  });

  it('prints the seed of generated values, and repeats them with --seed', async () => {
    await writeFile(
      join(dir, 'gen.flow.yaml'),
      ['flow: Generated', 'id: cli.gen', 'steps:', '  - { id: one, channel: api, request: { url: "${env.api}/slow/0?ref=${gen.digits(8)}" }, assert: { status: 200 } }'].join('\n'),
    );
    const io = fakeIo(dir);
    assert.equal(await main(['run', 'gen.flow.yaml', '--env-file', 'staging.yaml'], io), EXIT.ok, io.lines.join('\n'));
    assert.match(io.lines.join('\n'), /Seed [0-9a-f]{16}: run again with --seed [0-9a-f]{16} for the same generated values\./);

    const again = fakeIo(dir);
    assert.equal(await main(['run', 'gen.flow.yaml', '--env-file', 'staging.yaml', '--seed', 'my-seed'], again), EXIT.ok, again.errors.join('\n'));
    assert.match(again.lines.join('\n'), /Seed my-seed: run again with --seed my-seed/);

    // Flows without generated values do not mention a seed.
    await writeFile(
      join(dir, 'plain.flow.yaml'),
      ['flow: Plain', 'id: cli.plain', 'steps:', '  - { id: one, channel: api, request: { url: "${env.api}/slow/0" }, assert: { status: 200 } }'].join('\n'),
    );
    const plain = fakeIo(dir);
    assert.equal(await main(['run', 'plain.flow.yaml', '--env-file', 'staging.yaml'], plain), EXIT.ok, plain.lines.join('\n'));
    assert.doesNotMatch(plain.lines.join('\n'), /Seed /);

    const bad = fakeIo(dir);
    assert.equal(await main(['run', 'gen.flow.yaml', '--seed', 'has space'], bad), EXIT.usage);
    assert.match(bad.errors.join('\n'), /--seed: .*got "has space"/);
  });

  it('runs a flow once per row of a data set file, sending secret cells and masking them', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'sets', 'test-data'), { recursive: true });
    await writeFile(join(dir, 'sets', 'test-data', 'agents.csv'), '_label,agent,pin\nAgent 7,A7,secret:agent_07_pin\nAgent 8,A8,secret:agent_08_pin\n');
    await writeFile(
      join(dir, 'sets', 'agents.flow.yaml'),
      [
        'flow: Agents',
        'id: cli.agents',
        'data: { set: agents }',
        'steps:',
        '  - { id: login, channel: api, request: { url: "${env.api}/slow/0", headers: { x-pin: "${data.pin}" } }, assert: { status: 200, body.pin: "${data.pin}" } }',
      ].join('\n'),
    );
    await writeFile(join(dir, 'sets', 'staging.yaml'), `env:\n  api: ${baseUrl}\n`);
    const cwd = join(dir, 'sets');
    const env = { CW_SECRET_AGENT_07_PIN: '7777', CW_SECRET_AGENT_08_PIN: '8888' };

    const io = fakeIo(cwd, env);
    const code = await main(['run', 'agents.flow.yaml', '--env-file', 'staging.yaml', '--data-sets', 'test-data', '--json'], io);
    const out = io.lines.join('\n');
    assert.equal(code, EXIT.ok, out + io.errors.join('\n'));
    assert.equal((JSON.parse(out) as { rows: unknown[] }).rows.length, 2);
    assert.ok(!out.includes('7777') && !out.includes('8888'), 'secret values are masked');

    // The default folder is data-sets; a missing data set is a warning for validate and stops the run.
    const validate = fakeIo(cwd);
    assert.equal(await main(['validate', 'agents.flow.yaml'], validate), EXIT.ok);
    assert.match(validate.lines.join('\n'), /Data set "agents" is not in data-sets: add agents\.csv/);
    const run = fakeIo(cwd, env);
    assert.equal(await main(['run', 'agents.flow.yaml', '--env-file', 'staging.yaml'], run), EXIT.failed);
    assert.match(run.errors.join('\n'), /agents\.flow\.yaml can't run: data set "agents" is not in data-sets/);
    const listed = fakeIo(cwd);
    assert.equal(await main(['list', '.', '--data-sets', 'test-data', '--json'], listed), EXIT.ok);
    assert.equal((JSON.parse(listed.lines.join('\n')) as { rows: number }[])[0]?.rows, 2);

    // Secret values in a dataset are refused, from a data set or from --data.
    await writeFile(join(dir, 'sets', 'plain.csv'), 'agent,pin\nA7,1234\n');
    const plain = fakeIo(cwd, env);
    assert.equal(await main(['run', 'agents.flow.yaml', '--data', 'plain.csv'], plain), EXIT.usage);
    assert.match(plain.errors.join('\n'), /plain\.csv row 1: "pin" looks like a secret value/);
  });

  it('runs two parallel flows on a one-row pool one after the other, never together', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'pools', 'data-sets'), { recursive: true });
    await writeFile(join(dir, 'pools', 'data-sets', 'agents.yaml'), '- { _key: A7, _label: Agent 7 }\n');
    const flowFile = (id: string, wait = ''): string =>
      [
        `flow: Pool ${id}`,
        `id: cli.pool.${id}`,
        `data: { pool: agents${wait} }`,
        'steps:',
        '  - { id: login, channel: api, request: { url: "${env.api}/agent/${data._key}/200" }, assert: { status: 200 } }',
      ].join('\n');
    await writeFile(join(dir, 'pools', 'a.flow.yaml'), flowFile('a'));
    await writeFile(join(dir, 'pools', 'b.flow.yaml'), flowFile('b'));
    await writeFile(join(dir, 'pools', 'staging.yaml'), `env:\n  api: ${baseUrl}\n`);
    const cwd = join(dir, 'pools');

    mostAgentsBusy = 0;
    const io = fakeIo(cwd);
    const code = await main(['run', 'a.flow.yaml', 'b.flow.yaml', '--env-file', 'staging.yaml', '--parallel-flows', '2'], io);
    const out = io.lines.join('\n');
    assert.equal(code, EXIT.ok, out + io.errors.join('\n'));
    assert.equal(mostAgentsBusy, 1, 'the flows never used the agent at the same time');
    assert.match(out, /Running 2 flow\(s\).*2 at a time/);
    assert.match(out, /Row 1: Agent 7\n    ✓ login/);

    // One flow: the heading names the pool; --row does not apply.
    const single = fakeIo(cwd);
    assert.equal(await main(['run', 'a.flow.yaml', '--env-file', 'staging.yaml'], single), EXIT.ok, single.errors.join('\n'));
    assert.match(single.lines.join('\n'), /\(a\.flow\.yaml, 1 run\(s\) on rows leased from the pool "agents"\)/);
    const row = fakeIo(cwd);
    assert.equal(await main(['run', 'a.flow.yaml', '--row', '1'], row), EXIT.usage);
    assert.match(row.errors.join('\n'), /--row does not apply to a pool/);

    // A run that waits longer than wait fails with a plain message.
    await writeFile(join(dir, 'pools', 'impatient.flow.yaml'), flowFile('impatient', ', take: 2, wait: 50ms').replace('id: cli.pool.impatient', 'id: cli.pool.impatient\nparallelRows: 2'));
    const impatient = fakeIo(cwd);
    assert.equal(await main(['run', 'impatient.flow.yaml', '--env-file', 'staging.yaml'], impatient), EXIT.failed);
    const said = impatient.lines.join('\n');
    assert.match(said, /Run 2 of 2: no free row in the pool "agents"\n  ✗ No row of the pool "agents" came free within 50ms\. Its rows are held by impatient\.flow\.yaml\./);
    assert.doesNotMatch(said, /--row/);

    // A missing pool file stops the flow.
    await writeFile(join(dir, 'pools', 'nobody.flow.yaml'), flowFile('nobody').replace('pool: agents', 'pool: nobody'));
    const missing = fakeIo(cwd);
    assert.equal(await main(['run', 'nobody.flow.yaml'], missing), EXIT.failed);
    assert.match(missing.errors.join('\n'), /nobody\.flow\.yaml can't run: pool "nobody" is not in data-sets/);
  });

  it('reads a dataset from a database query, and explains when the query cannot run', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'qflows'), { recursive: true });
    await writeFile(
      join(dir, 'qflows', 'from-db.flow.yaml'),
      ['flow: From the database', 'id: cli.query-rows', 'data:', '  query: SELECT id FROM users LIMIT 5', 'steps:', '  - { id: get, channel: api, request: { url: "${env.api}/users/${data.id}" } }'].join('\n'),
    );
    await writeFile(join(dir, 'qflows', 'plain.flow.yaml'), ['flow: Plain', 'id: cli.plain', 'steps:', '  - { id: get, channel: api, request: { url: "${env.api}/users/1" } }'].join('\n'));
    // Nothing listens on port 1, so the query cannot run.
    await writeFile(join(dir, 'down.yaml'), `env:\n  api: ${baseUrl}\ndatabases:\n  default: { host: 127.0.0.1, port: 1, database: d, user: u }\n`);

    const one = fakeIo(dir);
    assert.equal(await main(['run', 'qflows/from-db.flow.yaml', '--env-file', 'down.yaml'], one), EXIT.failed);
    assert.match(one.errors.join('\n'), /from-db\.flow\.yaml can't run: The data query failed: Could not connect to the database at 127\.0\.0\.1:1\/d/);

    const suite = fakeIo(dir);
    assert.equal(await main(['run', 'qflows', '--env-file', 'down.yaml'], suite), EXIT.failed);
    const out = suite.lines.join('\n');
    assert.match(out, /✓ passed\s+Plain/);
    assert.match(out, /! invalid\s+qflows\/from-db\.flow\.yaml\s+The data query failed/);

    const validate = fakeIo(dir);
    assert.equal(await main(['validate', 'qflows'], validate), EXIT.ok, validate.lines.join('\n'));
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

  describe('suites and tags', () => {
    const suiteDir = (): string => join(dir, 'suite');
    const flowFile = (id: string, tags: string, path: string): string =>
      [
        `flow: Flow ${id}`,
        `id: suite.${id}`,
        `tags: [${tags}]`,
        'steps:',
        '  - id: call',
        '    channel: api',
        `    request: { url: "\${env.api}${path}" }`,
        '    assert: { status: 200, body.id: 1 }',
      ].join('\n');

    before(async () => {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(suiteDir(), 'payments'), { recursive: true });
      await writeFile(join(suiteDir(), 'payments', 'a.flow.yaml'), flowFile('a', 'smoke, payments', '/a'));
      await writeFile(join(suiteDir(), 'payments', 'b.flow.yaml'), flowFile('b', 'payments, wip', '/b'));
      await writeFile(join(suiteDir(), 'c.flow.yaml'), flowFile('c', 'smoke', '/c').replace('body.id: 1', 'body.id: 2'));
      await writeFile(join(dir, 'suite-env.yaml'), `env:\n  api: ${baseUrl}\n`);
    });

    it('runs every flow matching the tags with one summary and report', async () => {
      const io = fakeIo(dir);
      const code = await main(['run', 'suite', '--tags', 'smoke', '--env-file', 'suite-env.yaml', '--junit', 'suite.xml'], io);
      const out = io.lines.join('\n');
      assert.equal(code, EXIT.failed, out);
      assert.match(out, /Running 2 flow\(s\) matching smoke from suite/);
      assert.match(out, /\[1\/2\] Flow c/);
      assert.match(out, /\[2\/2\] Flow a/);
      assert.match(out, /Suite failed: 1 of 2 flow\(s\) passed, 1 failed/);
      const xml = await readFile(join(dir, 'suite.xml'), 'utf8');
      assert.match(xml, /<testsuites name="smoke" tests="2" failures="1"/);
    });

    it('combines tag groups and exclusions', async () => {
      const io = fakeIo(dir);
      const code = await main(['run', 'suite', '--tags', 'payments', '--exclude-tags', 'wip', '--env-file', 'suite-env.yaml'], io);
      assert.equal(code, EXIT.ok, io.lines.join('\n'));
      assert.match(io.lines.join('\n'), /Running 1 flow\(s\) matching payments; not wip/);

      const both = fakeIo(dir);
      assert.equal(await main(['run', 'suite', '--tags', 'payments', '--tags', 'smoke', '--env-file', 'suite-env.yaml'], both), EXIT.ok);
      assert.match(both.lines.join('\n'), /Suite passed: 1 of 1 flow\(s\) passed/);
    });

    it('stops early with --fail-fast', async () => {
      const io = fakeIo(dir);
      assert.equal(await main(['run', 'suite', '--fail-fast', '--env-file', 'suite-env.yaml'], io), EXIT.failed);
      const out = io.lines.join('\n');
      assert.match(out, /- not run\s+suite[\\/]payments[\\/]a\.flow\.yaml/);
      assert.match(out, /2 not run/);
    });

    it('explains when nothing matches, and rejects --row for suites', async () => {
      const none = fakeIo(dir);
      assert.equal(await main(['run', 'suite', '--tags', 'nightly'], none), EXIT.usage);
      assert.match(none.errors.join('\n'), /No flows match nightly \(3 flow file\(s\) checked\)/);
      const row = fakeIo(dir);
      assert.equal(await main(['run', 'suite', '--row', '1'], row), EXIT.usage);
      assert.match(row.errors.join('\n'), /--data and --row work with one flow file/);
    });

    it('reports broken files and still runs the others', async () => {
      await writeFile(join(suiteDir(), 'broken.flow.yaml'), 'flow: Broken\nid: suite.broken\nsteps:\n  - { id: x, channel: db }\n');
      try {
        const io = fakeIo(dir);
        const code = await main(['run', 'suite', '--tags', 'payments', '--exclude-tags', 'wip', '--env-file', 'suite-env.yaml', '--junit', 'broken.xml'], io);
        assert.equal(code, EXIT.failed);
        assert.match(io.errors.join('\n'), /broken\.flow\.yaml can't run: 1 error\(s\); first: line 4: steps\[0\]/);
        assert.match(io.lines.join('\n'), /Suite failed: 1 of 1 flow\(s\) passed, 0 failed, 0 incomplete, 1 invalid/);
        assert.match(await readFile(join(dir, 'broken.xml'), 'utf8'), /Flow files that could not run/);
      } finally {
        await rm(join(suiteDir(), 'broken.flow.yaml'));
      }
    });

    it('lists flows with their tags and channels', async () => {
      const io = fakeIo(dir);
      assert.equal(await main(['list', 'suite', '--tags', 'payments'], io), EXIT.ok);
      const out = io.lines.join('\n');
      assert.match(out, /Flow a {2}suite\.a {2}#smoke #payments/);
      assert.match(out, /1 step\(s\) · API/);
      assert.match(out, /2 flow\(s\) match payments/);
      const json = fakeIo(dir);
      await main(['list', 'suite', '--json'], json);
      assert.equal(JSON.parse(json.lines.join('\n')).length, 3);
    });

    it('flags duplicate flow ids across files', async () => {
      await writeFile(join(suiteDir(), 'dup.flow.yaml'), flowFile('a', 'smoke', '/a'));
      try {
        const io = fakeIo(dir);
        assert.equal(await main(['validate', 'suite'], io), EXIT.failed);
        assert.match(io.lines.join('\n'), /error {4}id: Flow id "suite\.a" is already used by suite[\\/]dup\.flow\.yaml/);
      } finally {
        await rm(join(suiteDir(), 'dup.flow.yaml'));
      }
    });
  });

  it('reads the web: section of the environment file and rejects mistakes', async () => {
    await writeFile(join(dir, 'web-bad.yaml'), 'web:\n  browser: safari\n');
    const io = fakeIo(dir);
    assert.equal(await main(['run', 'ok.flow.yaml', '--env-file', 'web-bad.yaml'], io), EXIT.usage);
    assert.match(io.errors.at(-1) ?? '', /web-bad\.yaml: web\.browser:/);
  });

  it('accepts --video and --trace modes and explains other values', async () => {
    const ok = fakeIo(dir, { CW_SECRET_PIN: '9876' });
    assert.equal(await main(['run', 'ok.flow.yaml', '--env-file', 'staging.yaml', '--video', 'on-failure', '--trace', 'on'], ok), EXIT.ok, [...ok.lines, ...ok.errors].join('\n'));
    // A run without web steps records nothing, so there is nothing to save.
    assert.doesNotMatch(ok.lines.join('\n'), /were recorded but not saved/);
    const bad = fakeIo(dir);
    assert.equal(await main(['run', 'ok.flow.yaml', '--trace', 'always'], bad), EXIT.usage);
    assert.match(bad.errors.join('\n'), /--trace needs off, on-failure or on; got "always"/);
  });

  it('--update-screenshots saves visual check baselines next to the flow, and later runs compare with them', { skip: browserInstalled ? false : 'Chromium is not installed' }, async () => {
    const page = 'data:text/html,<h1 style=color:teal>Welcome</h1>';
    await writeFile(join(dir, 'look.flow.yaml'), `flow: Look\nid: look.home\nsteps:\n  - id: home\n    channel: web\n    actions:\n      - goto: "${page}"\n      - expect: { screenshot: home }\n`);
    const first = fakeIo(dir);
    assert.equal(await main(['run', 'look.flow.yaml'], first), EXIT.failed);
    assert.match([...first.lines, ...first.errors].join("\n"), /There is no baseline for screenshot "home" yet/);
    const update = fakeIo(dir);
    assert.equal(await main(['run', 'look.flow.yaml', '--update-screenshots'], update), EXIT.ok, [...update.lines, ...update.errors].join('\n'));
    assert.ok((await readFile(join(dir, 'screenshots', 'look.home', 'home-chromium.png'))).length > 100);
    const again = fakeIo(dir);
    assert.equal(await main(['run', 'look.flow.yaml'], again), EXIT.ok, [...again.lines, ...again.errors].join('\n'));
  });

  it('writes evidence files with --evidence', async () => {
    const io = fakeIo(dir, { CW_SECRET_PIN: '9876' });
    const code = await main(['run', 'ok.flow.yaml', '--env-file', 'staging.yaml', '--evidence', 'evidence'], io);
    assert.equal(code, EXIT.ok, [...io.lines, ...io.errors].join('\n'));
    assert.match(io.lines.join('\n'), /Evidence: 2 file\(s\) written to evidence/);
    const { readdir } = await import('node:fs/promises');
    const files = (await readdir(join(dir, 'evidence', 'cli-run'))).sort();
    assert.equal(files.length, 2);
    assert.match(files[0] ?? '', /^get-1-get-.*\.txt$/);
    const request = await readFile(join(dir, 'evidence', 'cli-run', files[0] ?? ''), 'utf8');
    assert.ok(request.includes('x-pin: ••••') || request.includes('••••'), request);
    assert.ok(!request.includes('9876'));
  });

  describe('load tests with cw run (ADR 0063)', () => {
    it('explains mistakes in the perf: section', async () => {
      await writeFile(join(dir, 'perf-bad-env.yaml'), 'perf:\n  hosts: []\n');
      const io = fakeIo(dir);
      assert.equal(await main(['run', 'perf-any.flow.yaml', '--env-file', 'perf-bad-env.yaml'], io), EXIT.usage);
      assert.match(io.errors.join('\n'), /perf-bad-env\.yaml: perf\.hosts: List at least one host that load tests may call/);
    });

    it('runs a load test against an allowed host with k6', { skip: k6Installed() ? false : 'k6 is not installed (CI installs it)' }, async () => {
      const target = createServer((_req, res) => res.end('ok'));
      await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
      try {
        const port = (target.address() as AddressInfo).port;
        await writeFile(join(dir, 'perf-env.yaml'), `env:\n  target: http://127.0.0.1:${port}\nperf:\n  hosts: ["127.0.0.1"]\n  maxUsers: 5\n`);
        await writeFile(
          join(dir, 'perf-ok.flow.yaml'),
          ['flow: Load', 'id: cli.perf', 'steps:', '  - id: load', '    channel: perf', '    request: { url: "${env.target}/" }', '    profile: { users: 2, duration: 3s, thresholds: { p95: 2s, errors: 1% } }', ''].join('\n'),
        );
        const io = fakeIo(dir);
        assert.equal(await main(['run', 'perf-ok.flow.yaml', '--env-file', 'perf-env.yaml'], io), EXIT.ok, [...io.lines, ...io.errors].join('\n'));
      } finally {
        target.close();
      }
    });
  });

  describe('cw record', () => {
    it('records a person in a browser into a new flow file that cw run passes (build plan 17.1)', { skip: browserInstalled ? false : 'Chromium is not installed' }, async () => {
      const site = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          '<!doctype html><title>Notes</title><label>Note <input name="note"></label><button onclick="document.querySelector(\'#out\').textContent = \'Saved: \' + document.querySelector(\'input\').value">Save note</button><p id="out"></p>',
        );
      });
      await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
      try {
        const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
        await writeFile(join(dir, 'record-env.yaml'), `web:\n  baseUrl: ${siteUrl}\n  screenshots: off\n`);
        const { recordInBrowser } = await import('@chainwright/engine');
        const io = {
          ...fakeIo(dir),
          recordBrowser: (o: Parameters<NonNullable<Io['recordBrowser']>>[0]) =>
            recordInBrowser({
              ...o,
              headless: true,
              drive: async (page) => {
                await page.getByLabel('Note').fill('Call the bank');
                await page.getByRole('button', { name: 'Save note' }).click();
                await page.getByText('Saved: Call the bank').waitFor();
              },
            }),
        };
        assert.equal(await main(['record', 'notes-app.flow.yaml', '--env-file', 'record-env.yaml'], io), EXIT.ok, [...io.lines, ...io.errors].join('\n'));
        const out = io.lines.join('\n');
        assert.match(out, /Recording in a new browser window, starting at http:\/\/127\.0\.0\.1:\d+\./);
        assert.match(out, /type into label "Note"\n {2}click button "Save note"/);
        assert.match(out, /✓ Saved 3 actions as step "recorded" in notes-app\.flow\.yaml\./);
        const saved = await readFile(join(dir, 'notes-app.flow.yaml'), 'utf8');
        assert.match(saved, /^flow: Notes app\nid: recorded\.notes-app\nsteps:\n {2}# Recorded on \d{4}-\d{2}-\d{2}\./);
        assert.match(saved, / {6}- goto: \/\n {6}- fill: \{ target: \{ label: Note \}, value: Call the bank \}\n {6}- click: \{ role: button, name: Save note \}\n$/);
        const run = fakeIo(dir);
        assert.equal(await main(['run', 'notes-app.flow.yaml', '--env-file', 'record-env.yaml'], run), EXIT.ok, [...run.lines, ...run.errors].join('\n'));
      } finally {
        site.close();
      }
    });

    it('adds a step to an existing flow, keeps the file as it was, and names the secrets to set', async () => {
      const original = ['# Payments team: keep this comment', 'flow: Sign in', 'id: cli.record', 'steps:', '    - id: recorded', '      channel: api', '      request: { url: "https://example.test/health" }', 'teardown:', '    - id: tidy', '      channel: api', '      request: { url: "https://example.test/tidy" }', ''].join('\n');
      await writeFile(join(dir, 'record-into.flow.yaml'), original);
      const recording = {
        actions: [{ goto: '/login' }, { fill: { target: { label: 'Password' }, value: '${secrets.password}' } }, { click: { role: 'button', name: 'Log in' } }],
        secrets: ['password'],
      };
      const io = { ...fakeIo(dir), recordBrowser: async () => recording };
      assert.equal(await main(['record', 'record-into.flow.yaml', '--url', 'https://example.test/login'], io), EXIT.ok, [...io.lines, ...io.errors].join('\n'));
      const saved = await readFile(join(dir, 'record-into.flow.yaml'), 'utf8');
      assert.ok(saved.startsWith(original.split('teardown:')[0] ?? 'x'), 'everything before the new step is unchanged');
      assert.match(saved, /request: \{ url: "https:\/\/example\.test\/health" \}\n {4}# Recorded on [\d-]+\. Add checks \(expect\) for what should be true afterwards\.\n {4}- id: recorded_2\n {6}channel: web\n {6}actions:\n {8}- goto: \/login\n {8}- fill: \{ target: \{ label: Password \}, value: "\$\{secrets\.password\}" \}\n {8}- click: \{ role: button, name: Log in \}\nteardown:\n {4}- id: tidy/);
      assert.match(io.lines.join('\n'), /the step uses \$\{secrets\.password\}\. Set CW_SECRET_PASSWORD before running it\./);
      const check = fakeIo(dir);
      assert.equal(await main(['validate', 'record-into.flow.yaml'], check), EXIT.ok, [...check.lines, ...check.errors].join('\n'));

      const taken = { ...fakeIo(dir), recordBrowser: async () => recording };
      assert.equal(await main(['record', 'record-into.flow.yaml', '--url', 'https://example.test/', '--step', 'tidy'], taken), EXIT.usage);
      assert.match(taken.errors.join('\n'), /already has a step "tidy"\. Choose another id\./);
      const nowhere = fakeIo(dir);
      assert.equal(await main(['record', 'new.flow.yaml'], nowhere), EXIT.usage);
      assert.match(nowhere.errors.join('\n'), /cw record needs a page to start on: --url/);
      const empty = { ...fakeIo(dir), recordBrowser: async () => ({ actions: [{ goto: '/' }], secrets: [] }) };
      assert.equal(await main(['record', 'empty.flow.yaml', '--url', 'https://example.test/'], empty), EXIT.ok);
      assert.match(empty.lines.join('\n'), /Nothing was recorded after opening the page; empty\.flow\.yaml was not changed\./);
    });

    it('records a mobile step from what the person picks on the device screen, which cw run passes (build plan 19.6a)', async () => {
      const appium = await startAppiumStandIn(agentApp());
      try {
        await writeFile(join(dir, 'record-mobile-env.yaml'), `mobile:\n  server: ${appium.url}\n  app: /builds/agent.apk\n  actionTimeout: 1s\n  screenshots: off\n`);
        const scripted = (answers: string[]): NonNullable<Io['readLine']> => async () => answers.shift();
        // 2 is the Agent ID field, 3 the PIN field and 4 the Log in button on the stand-in's sign-in screen.
        const io = { ...fakeIo(dir), readLine: scripted(['type 2 A-204', 'tap 9', 'tap Nowhere', 'jump', 'type PIN 4321', 'tap "Log in"', 'swipe up', 'done']) };
        assert.equal(await main(['record', 'agent-app.flow.yaml', '--mobile', '--env-file', 'record-mobile-env.yaml'], io), EXIT.ok, [...io.lines, ...io.errors].join('\n'));
        const out = io.lines.join('\n');
        assert.match(out, /On the screen of com\.demo\.agent:\n {4}1\. text "Agent sign-in" \(testId title\)\n {4}2\. textbox "Agent ID"/);
        assert.match(out, /✓ fill hint "PIN" with "\$\{secrets\.pin\}"/);
        assert.doesNotMatch(out, /4321/, 'the typed PIN is not shown');
        assert.match(out, /✓ Saved 5 actions as step "recorded" in agent-app\.flow\.yaml\.\n.*Set CW_SECRET_PIN before running it\./);
        assert.match(io.errors.join('\n'), /There is no element 9 on the screen; pick a number from 1 to 4/);
        assert.match(io.errors.join('\n'), /"jump" is not something the recorder does; type help to see what it does/);
        assert.match(io.errors.join('\n'), /Nothing on the screen is called "Nowhere"; use a number from the list/);
        const saved = await readFile(join(dir, 'agent-app.flow.yaml'), 'utf8');
        assert.match(saved, / {4}channel: mobile\n {4}timeout: 2m\n {4}actions:\n {6}- launch\n {6}- fill: \{ target: \{ placeholder: Agent ID \}, value: A-204 \}\n {6}- fill: \{ target: \{ placeholder: PIN \}, value: "\$\{secrets\.pin\}" \}\n {6}- tap: \{ role: button, name: Log in \}\n {6}- swipe: up\n$/);
        assert.equal(appium.open(), 0, 'the Appium session is ended');

        const run = fakeIo(dir, { CW_SECRET_PIN: '4321' });
        assert.equal(await main(['run', 'agent-app.flow.yaml', '--env-file', 'record-mobile-env.yaml'], run), EXIT.ok, [...run.lines, ...run.errors].join('\n'));

        const cancelled = { ...fakeIo(dir), readLine: scripted(['type 2 A-1', 'cancel']) };
        assert.equal(await main(['record', 'never.flow.yaml', '--mobile', '--env-file', 'record-mobile-env.yaml'], cancelled), EXIT.ok);
        assert.match(cancelled.lines.join('\n'), /Recording cancelled; never\.flow\.yaml was not changed\./);
        await assert.rejects(readFile(join(dir, 'never.flow.yaml')));
        const noMobile = { ...fakeIo(dir), readLine: scripted([]) };
        assert.equal(await main(['record', 'x.flow.yaml', '--mobile'], noMobile), EXIT.usage);
        assert.match(noMobile.errors.join('\n'), /cw record --mobile needs --env-file with a mobile: section/);
        const both = fakeIo(dir);
        assert.equal(await main(['record', 'x.flow.yaml', '--mobile', '--url', '/'], both), EXIT.usage);
        assert.match(both.errors.join('\n'), /--url is for web recordings/);
      } finally {
        await appium.close();
      }
    });
  });

  describe('cw author', () => {
    const FLOW = [
      'flow: Author demo',
      'id: cli.author',
      'steps:',
      '  - id: fetch',
      '    channel: api',
      '    intent: Read user 1 and check the request succeeded',
    ].join('\n');

    function scripted(answers: Partial<CompileResult>[]): { factory: NonNullable<Io['makeCompiler']>; asked: string[] } {
      const asked: string[] = [];
      const factory: NonNullable<Io['makeCompiler']> = (options) => ({
        model: options.model ?? 'scripted',
        compile: async (req) => {
          asked.push(req.retry ? req.retry.feedback : req.userText);
          const next = answers.shift() ?? {};
          return { status: 'compiled', stepYaml: '', questions: [], notes: '', confidence: 0.9, model: options.model ?? 'scripted', ...next };
        },
      });
      return { factory, asked };
    }

    it('shows a proposal without changing the file, then saves it with --write', async () => {
      await writeFile(join(dir, 'author.flow.yaml'), FLOW);
      await writeFile(join(dir, 'author-env.yaml'), `env:\n  api: ${baseUrl}\n`);
      const answer = { stepYaml: 'request: { url: "${env.api}/users/1" }\nassert: { status: 200 }', notes: 'Assumed GET.' };

      const preview = scripted([answer]);
      const io1 = { ...fakeIo(dir), makeCompiler: preview.factory };
      assert.equal(await main(['author', 'author.flow.yaml', '--env-file', 'author-env.yaml'], io1), EXIT.ok, io1.lines.join('\n'));
      const out1 = io1.lines.join('\n');
      assert.match(out1, /✓ fetch \[API\] compiled confidence 0\.90/);
      assert.match(out1, /url: \$\{env\.api\}\/users\/1/);
      assert.match(out1, /Note: Assumed GET\./);
      assert.match(out1, /This is a proposal\. Run again with --write/);
      assert.equal(await readFile(join(dir, 'author.flow.yaml'), 'utf8'), FLOW, 'the file is not changed without --write');
      assert.match(preview.asked[0] ?? '', /env: env\.api/);

      const save = scripted([answer]);
      const io2 = { ...fakeIo(dir), makeCompiler: save.factory };
      assert.equal(await main(['author', 'author.flow.yaml', '--env-file', 'author-env.yaml', '--write', '--model', 'claude-sonnet-5-5'], io2), EXIT.ok);
      const saved = await readFile(join(dir, 'author.flow.yaml'), 'utf8');
      assert.match(saved, /# Compiled from the intent by Chainwright Author \(claude-sonnet-5-5\)/);
      assert.match(io2.lines.join('\n'), /Saved to author\.flow\.yaml/);

      // The saved flow now runs.
      const run = fakeIo(dir);
      assert.equal(await main(['run', 'author.flow.yaml', '--env-file', 'author-env.yaml'], run), EXIT.ok, run.lines.join('\n'));

      // Nothing left to compile.
      const again = { ...fakeIo(dir), makeCompiler: scripted([]).factory };
      assert.equal(await main(['author', 'author.flow.yaml'], again), EXIT.ok);
      assert.match(again.lines.join('\n'), /Nothing to compile/);
    });

    it('--figma writes a valid web flow from a Figma prototype before the page exists (build plan 16.2)', async () => {
      // A stand-in for Figma's REST API that answers with a recorded file.
      const recorded = await readFile(fileURLToPath(new URL('../../../packages/author/fixtures/agent-portal.figma.json', import.meta.url)), 'utf8');
      const tokens: (string | undefined)[] = [];
      const figma = createServer((req, res) => {
        tokens.push(req.headers['x-figma-token'] as string | undefined);
        if (req.url !== '/v1/files/AbCdEf1234567890') return void res.writeHead(404).end('{"status":404,"err":"Not found"}');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(recorded);
      });
      await new Promise<void>((r) => figma.listen(0, '127.0.0.1', r));
      try {
        const env = { CW_SECRET_FIGMA_TOKEN: 'figd_test', CW_FIGMA_API_URL: `http://127.0.0.1:${(figma.address() as AddressInfo).port}` };
        const flow = [
          'flow: Agent cash-out from the design',
          'id: cli.figma',
          'steps:',
          '  - id: sign_in',
          '    channel: web',
          '    intent: Sign in to the agent portal as agent 40211',
          '  - id: cash_out',
          '    channel: web',
          '    intent: Cash out 50 and confirm it',
          '',
        ].join('\n');
        await writeFile(join(dir, 'figma.flow.yaml'), flow);
        const link = 'https://www.figma.com/design/AbCdEf1234567890/Agent-portal?node-id=1-2';
        const answers = [
          {
            stepYaml: [
              'actions:',
              '  - goto: /sign-in',
              '  - fill: { target: { label: Agent ID }, value: "40211" }',
              '  - click: { role: button, name: Log in }',
              '  - expect: { target: { text: Signed in }, visible: true }',
            ].join('\n'),
            confidence: 0.75,
          },
          {
            stepYaml: [
              'actions:',
              '  - click: { role: button, name: Cash out }',
              '  - fill: { target: { label: Amount }, value: "50" }',
              '  - click: { role: button, name: Confirm }',
              '  - click: { role: button, name: "Yes, cash out" }',
            ].join('\n'),
            confidence: 0.75,
          },
        ];
        const author = scripted(answers);
        const io = { ...fakeIo(dir, env), makeCompiler: author.factory };
        assert.equal(await main(['author', 'figma.flow.yaml', '--figma', link, '--write'], io), EXIT.ok, [...io.lines, ...io.errors].join('\n'));
        assert.deepEqual(tokens, ['figd_test'], 'one request, with the token from the secret');
        assert.match(io.lines.join('\n'), /Reading the Figma design to ground web steps in it…/);
        // Each web step saw the design, starting from the linked frame.
        for (const asked of author.asked) {
          assert.match(asked, /<design source="figma:AbCdEf1234567890\?node-id=1:2" name="Agent portal">/);
          assert.match(asked, /- "Log in" \(component "Button\/Primary"\): on click goes to screen "Home"/);
        }
        const saved = await readFile(join(dir, 'figma.flow.yaml'), 'utf8');
        assert.match(saved, /name: Log in/);
        assert.match(saved, /name: "?Yes, cash out"?\n/);
        const check = fakeIo(dir);
        assert.equal(await main(['validate', 'figma.flow.yaml'], check), EXIT.ok, [...check.lines, ...check.errors].join('\n'));

        // Without a token, or with a wrong link, it says what to do.
        const noToken = { ...fakeIo(dir), makeCompiler: scripted([]).factory };
        await writeFile(join(dir, 'figma.flow.yaml'), flow);
        assert.equal(await main(['author', 'figma.flow.yaml', '--figma', link], noToken), EXIT.usage);
        assert.match(noToken.errors.join('\n'), /--figma needs a Figma personal access token in CW_SECRET_FIGMA_TOKEN/);
        const wrong = { ...fakeIo(dir, env), makeCompiler: scripted([]).factory };
        assert.equal(await main(['author', 'figma.flow.yaml', '--figma', 'https://www.figma.com/design/ZZZZZZZZZZZZ/x'], wrong), EXIT.usage);
        assert.match(wrong.errors.join('\n'), /Figma has no file ZZZZZZZZZZZZ, or the token's account cannot open it/);
      } finally {
        figma.close();
      }
    });

    it('--explore runs the earlier steps and grounds the next web step in the page they reach', { skip: browserInstalled ? false : 'Chromium is not installed' }, async () => {
      const site = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          req.url === '/account'
            ? '<!doctype html><title>Account</title><h1>Your account</h1><button>Close account</button>'
            : '<!doctype html><title>Start</title><a href="/account">My account</a>',
        );
      });
      await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
      try {
        const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
        await writeFile(join(dir, 'explore-env.yaml'), `web:\n  baseUrl: ${siteUrl}\n`);
        await writeFile(
          join(dir, 'explore.flow.yaml'),
          [
            'flow: Explore demo',
            'id: cli.explore',
            'steps:',
            '  - id: open',
            '    channel: web',
            '    actions: [{ goto: / }, { click: { role: link, name: My account } }]',
            '  - id: close',
            '    channel: web',
            '    intent: Press the close account button',
          ].join('\n'),
        );
        const script = scripted([{ stepYaml: 'actions: [{ click: { role: button, name: Close account } }]' }]);
        const io = { ...fakeIo(dir), makeCompiler: script.factory };
        assert.equal(await main(['author', 'explore.flow.yaml', '--env-file', 'explore-env.yaml', '--explore'], io), EXIT.ok, io.lines.join('\n'));
        const out = io.lines.join('\n');
        assert.match(out, /Exploring: earlier steps run for real against http:\/\/127\.0\.0\.1:\d+/);
        assert.match(out, /Page: Written against http:\/\/127\.0\.0\.1:\d+\/account after running open\./);
        assert.match(script.asked[0] ?? '', /<page_snapshot url="http:\/\/127\.0\.0\.1:\d+\/account" title="Account">/);
        assert.match(script.asked[0] ?? '', /button "Close account"/);
      } finally {
        site.closeAllConnections();
        site.close();
      }
    });

    it('returns the incomplete code when the Author asks a question', async () => {
      await writeFile(join(dir, 'author-q.flow.yaml'), FLOW.replace('cli.author', 'cli.author-q'));
      const io = { ...fakeIo(dir), makeCompiler: scripted([{ status: 'needs_info', questions: ['Which API base URL?'] }]).factory };
      assert.equal(await main(['author', 'author-q.flow.yaml'], io), EXIT.incomplete);
      assert.match(io.lines.join('\n'), /\? fetch \[API\] needs information[\s\S]*- Which API base URL\?/);
    });

    it('rejects bad options and oversized API definitions', async () => {
      const io = { ...fakeIo(dir), makeCompiler: scripted([]).factory };
      assert.equal(await main(['author'], io), EXIT.usage);
      assert.equal(await main(['author', 'author-q.flow.yaml', '--effort', 'extreme'], io), EXIT.usage);
      assert.match(io.errors.at(-1) ?? '', /--effort must be one of low, medium, high, xhigh, max/);
      await writeFile(join(dir, 'huge.yaml'), 'x'.repeat(400_001));
      assert.equal(await main(['author', 'author-q.flow.yaml', '--spec', 'huge.yaml'], io), EXIT.usage);
      assert.match(io.errors.at(-1) ?? '', /too large to send/);
      assert.equal(await main(['author', 'author-q.flow.yaml', '--provider', 'gpt'], io), EXIT.usage);
      assert.match(io.errors.at(-1) ?? '', /--provider must be one of claude, openai-compatible; got "gpt"/);
    });

    it('explains provider settings that cannot work, before sending anything', async () => {
      await writeFile(join(dir, 'author-p.flow.yaml'), FLOW.replace('cli.author', 'cli.author-p'));
      const io = fakeIo(dir);
      assert.equal(await main(['author', 'author-p.flow.yaml', '--provider', 'openai-compatible', '--model', 'qwen3'], io), EXIT.usage);
      assert.match(io.errors.at(-1) ?? '', /needs a base URL and a model/);
      assert.equal(await main(['author', 'author-p.flow.yaml', '--base-url', 'http://localhost:11434/v1'], io), EXIT.usage);
      assert.match(io.errors.at(-1) ?? '', /only used with the openai-compatible provider/);
    });

    it('compiles through an OpenAI-compatible server with --provider and --base-url', async () => {
      const bodies: Record<string, unknown>[] = [];
      let auth: string | undefined;
      const llm = createServer((req, res) => {
        let text = '';
        req.on('data', (c) => (text += String(c)));
        req.on('end', () => {
          bodies.push(JSON.parse(text) as Record<string, unknown>);
          auth = req.headers.authorization;
          const content = JSON.stringify({
            status: 'compiled',
            step_yaml: 'request: { url: "${env.api}/users/1" }\nassert: { status: 200 }',
            questions: [],
            notes: '',
            confidence: 0.8,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ model: 'local-model', choices: [{ finish_reason: 'stop', message: { content } }], usage: {} }));
        });
      });
      await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r));
      try {
        const port = (llm.address() as AddressInfo).port;
        await writeFile(join(dir, 'author-o.flow.yaml'), FLOW.replace('cli.author', 'cli.author-o'));
        await writeFile(join(dir, 'author-env.yaml'), `env:\n  api: ${baseUrl}\n`);
        const io = fakeIo(dir, { OPENAI_API_KEY: 'local-test-key' });
        const args = ['author', 'author-o.flow.yaml', '--env-file', 'author-env.yaml', '--provider', 'openai-compatible', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'local-model', '--write'];
        assert.equal(await main(args, io), EXIT.ok, [...io.lines, ...io.errors].join('\n'));
        assert.match(io.lines.join('\n'), /with local-model/);
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0]?.model, 'local-model');
        assert.equal(auth, 'Bearer local-test-key');
        assert.match(await readFile(join(dir, 'author-o.flow.yaml'), 'utf8'), /Chainwright Author \(local-model\)/);

        // A server whose key lives in another variable, such as NVIDIA's free API.
        await writeFile(join(dir, 'author-n.flow.yaml'), FLOW.replace('cli.author', 'cli.author-n'));
        const nv = fakeIo(dir, { NVIDIA_API_KEY: 'nvapi-test-key' });
        const nvArgs = ['author', 'author-n.flow.yaml', '--env-file', 'author-env.yaml', '--provider', 'openai-compatible', '--base-url', `http://127.0.0.1:${port}/v1`, '--model', 'openai/gpt-oss-120b', '--api-key-env', 'NVIDIA_API_KEY'];
        assert.equal(await main(nvArgs, nv), EXIT.ok, [...nv.lines, ...nv.errors].join('\n'));
        assert.equal(auth, 'Bearer nvapi-test-key');
        const pasted = fakeIo(dir);
        assert.equal(await main([...nvArgs.slice(0, -1), 'nvapi-abc123'], pasted), EXIT.usage);
        assert.match(pasted.errors.join('\n'), /--api-key-env takes the name of an environment variable/);

        const run = fakeIo(dir);
        assert.equal(await main(['run', 'author-o.flow.yaml', '--env-file', 'author-env.yaml'], run), EXIT.ok, run.lines.join('\n'));
      } finally {
        await new Promise<void>((r) => llm.close(() => r()));
      }
    });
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
