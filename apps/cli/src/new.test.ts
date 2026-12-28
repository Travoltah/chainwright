import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseFlow } from '@chainwright/flow-schema';
import { EXIT, main, type Io } from './main.js';

function fakeIo(cwd: string, answers?: string[]): Io & { lines: string[]; errors: string[]; asked: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  const asked: string[] = [];
  return {
    lines,
    errors,
    asked,
    out: (l) => lines.push(l),
    err: (l) => errors.push(l),
    env: {},
    cwd,
    color: false,
    ...(answers ? { ask: async (q: string) => (asked.push(q), answers.shift()) } : {}),
  };
}

let dir = '';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-new-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('cw new (13.1)', () => {
  it('lists the templates', async () => {
    const io = fakeIo(dir);
    assert.equal(await main(['new'], io), EXIT.ok);
    assert.equal(io.lines[0], 'Templates (cw new --template <name>):');
    assert.match(io.lines.join('\n'), /cash-out +Agent cash-out: A customer dials the USSD menu/);
  });

  it('cw new --template cash-out writes a flow that validates', async () => {
    const io = fakeIo(dir);
    const code = await main(['new', '--template', 'cash-out', '--set', 'msisdn=254700000009', '--set', 'agent=40299', '--set', 'amount=750'], io);
    assert.equal(code, EXIT.ok, io.errors.join('\n'));
    assert.equal(io.lines[0], '✓ Wrote cash-out.flow.yaml from the cash-out template.');
    const written = await readFile(join(dir, 'cash-out.flow.yaml'), 'utf8');
    const flow = parseFlow(written);
    assert.deepEqual(flow.issues.filter((i) => i.level === 'error'), []);
    assert.deepEqual(flow.flow?.context, { msisdn: '254700000009', agent: '40299', amount: 750, fee: 10 });

    const check = fakeIo(dir);
    assert.equal(await main(['validate', 'cash-out.flow.yaml'], check), EXIT.ok, check.errors.join('\n'));
  });

  it('will not replace a file unless told to', async () => {
    const set = ['--set', 'msisdn=254700000009', '--set', 'agent=40299'];
    const io = fakeIo(dir);
    assert.equal(await main(['new', '--template', 'cash-out', ...set, '--out', 'mine.flow.yaml'], io), EXIT.ok);
    const again = fakeIo(dir);
    assert.equal(await main(['new', '--template', 'cash-out', ...set, '--out', 'mine.flow.yaml'], again), EXIT.usage);
    assert.match(again.errors.join('\n'), /mine\.flow\.yaml already exists\. Choose another file with --out, or add --force/);
    assert.equal(await main(['new', '--template', 'cash-out', ...set, '--out', 'mine.flow.yaml', '--force'], fakeIo(dir)), EXIT.ok);
  });

  it('without a terminal, says which values to give', async () => {
    const io = fakeIo(dir);
    assert.equal(await main(['new', '--template', 'cash-out', '--out', 'missing.flow.yaml'], io), EXIT.usage);
    assert.deepEqual(io.errors, [
      "Give msisdn: The customer's phone number, in international form without + (for example 254700000001).",
      'Give agent: The agent number the customer withdraws at (for example 40211).',
      'Give each with --set name=value, for example: cw new --template cash-out --set msisdn=254700000001 --set agent=40211',
    ]);
  });

  it('in a terminal, asks for each value not given; Enter keeps the default', async () => {
    const io = fakeIo(dir, ['254700000123', '', '']);
    assert.equal(await main(['new', '--template', 'cash-out', '--set', 'agent=40299', '--out', 'asked.flow.yaml'], io), EXIT.ok, io.errors.join('\n'));
    assert.match(io.asked[0] ?? '', /^The customer's phone number.* \(for example 254700000001\): $/);
    assert.match(io.asked[1] ?? '', /\[500\]: $/);
    const flow = parseFlow(await readFile(join(dir, 'asked.flow.yaml'), 'utf8'));
    assert.deepEqual(flow.flow?.context, { msisdn: '254700000123', agent: '40299', amount: 500, fee: 10 });
  });

  it('uses a team template from --templates before the built-in ones, and says what is wrong with a bad one', async () => {
    const own = join(dir, 'own');
    await mkdir(own);
    await writeFile(
      join(own, 'ping.template.yaml'),
      'template:\n  name: ping\n  title: Ping\n  description: Checks a service answers.\n  parameters:\n    - name: path\n      description: The path\n      default: /health\n\nflow: Ping\nid: ops.ping\nsteps:\n  - id: get\n    channel: api\n    request: { url: "${env.base}{{path}}" }\n    assert: { status: 200 }\n',
    );
    await writeFile(join(own, 'broken.template.yaml'), 'template:\n  name: broken\n  title: Broken\n  description: x\n  parameters: []\n\nflow: B\nsteps: []\n');
    const list = fakeIo(dir);
    assert.equal(await main(['new', '--templates', 'own'], list), EXIT.ok);
    assert.match(list.lines.join('\n'), /broken +has mistakes/);
    assert.match(list.lines.join('\n'), /ping +Ping: Checks a service answers\./);

    const io = fakeIo(dir);
    assert.equal(await main(['new', '--templates', 'own', '--template', 'ping'], io), EXIT.ok, io.errors.join('\n'));
    assert.match(await readFile(join(dir, 'ping.flow.yaml'), 'utf8'), /url: "\$\{env\.base\}\/health"/);
    assert.deepEqual(io.lines.slice(1), ['  Next: cw validate ping.flow.yaml, then cw run ping.flow.yaml --env-file <your environment>.']);

    // A step with only an intent is named, with the command that writes it.
    await writeFile(join(own, 'plain.template.yaml'), 'template:\n  name: plain\n  title: Plain\n  description: x\n  parameters:\n    - name: who\n      description: Who\n      default: me\n\nflow: Plain {{who}}\nid: p\nsteps:\n  - id: look\n    channel: web\n    intent: Open the home page\n');
    const plain = fakeIo(dir);
    assert.equal(await main(['new', '--templates', 'own', '--template', 'plain'], plain), EXIT.ok, plain.errors.join('\n'));
    assert.match(plain.lines.join('\n'), /Step look is in plain English\. Before the run, have the AI Author write the details: cw author plain\.flow\.yaml --write/);

    const bad = fakeIo(dir);
    assert.equal(await main(['new', '--templates', 'own', '--template', 'broken'], bad), EXIT.failed);
    assert.match(bad.errors.join('\n'), /The template broken\.template\.yaml has mistakes/);

    const none = fakeIo(dir);
    assert.equal(await main(['new', '--template', 'nope'], none), EXIT.usage);
    assert.match(none.errors[0] ?? '', /^There is no template "nope"\. Templates: airtime-top-up, cash-out, kyc-upgrade, loan-disbursement, p2p-transfer, sim-swap-check\./);
  });
});
