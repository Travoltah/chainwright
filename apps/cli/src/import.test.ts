import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseFlow, SHEET_COLUMNS, type Flow, type Step } from '@chainwright/flow-schema';
import { loadFlowFile } from './flows.js';
import { EXIT, main, type Io } from './main.js';
import { findFlowFiles } from './shared.js';
import { writeXlsx } from './xlsx.js';

const repo = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

function fakeIo(cwd: string): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env: {}, cwd, color: false };
}

const allSteps = (f: Flow): Step[] => [...f.setup, ...f.steps, ...f.teardown];

let dir = '';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-import-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function readFlows(folder: string): Promise<Map<string, Flow>> {
  const flows = new Map<string, Flow>();
  for (const name of await readdir(folder)) {
    const parsed = parseFlow(await readFile(join(folder, name), 'utf8'));
    assert.ok(parsed.flow, `${name}: ${parsed.issues.map((i) => i.message).join('; ')}`);
    flows.set(parsed.flow.id, parsed.flow);
  }
  return flows;
}

describe('cw import (15.1b)', () => {
  it('round-trips the example flows through a sheet, keeping every step name and intent (the 15.1b done-when)', async () => {
    const sheet = join(dir, 'examples.xlsx');
    const ex = fakeIo(repo);
    assert.equal(await main(['export', 'examples/flows', 'examples/demo/flows', '--out', sheet], ex), EXIT.ok, ex.errors.join('\n'));
    // Run where the export ran, so the File column finds the flows and their settings (context, data) are kept.
    const io = fakeIo(repo);
    assert.equal(await main(['import', sheet, '--out', join(dir, 'round-trip')], io), EXIT.ok, io.errors.join('\n'));
    const imported = await readFlows(join(dir, 'round-trip'));

    const files = await findFlowFiles(['examples/flows', 'examples/demo/flows'], repo);
    let steps = 0;
    for (const f of files) {
      const original = (await loadFlowFile(f, ex)).flow;
      assert.ok(original, f);
      const back = imported.get(original.id);
      assert.ok(back, `${original.id} was imported`);
      assert.equal(back.flow, original.flow);
      assert.deepEqual([back.context, back.tags, back.requirement], [original.context, original.tags, original.requirement], `${original.id} keeps its settings`);
      for (const part of ['setup', 'steps', 'teardown'] as const) {
        assert.deepEqual(
          back[part].map((s) => [s.id, s.name, s.channel, s.intent]),
          original[part].map((s) => [s.id, s.name, s.channel, (s.intent ?? s.name)?.trim()]),
          `${original.id} ${part}: ids, names, channels and intents (a step without an intent takes its name; cells are trimmed)`,
        );
      }
      steps += allSteps(original).length;
      for (const s of allSteps(back)) assert.ok(!('request' in s) && !('query' in s), 'imported steps are plain English only');
    }
    assert.equal(imported.size, files.length);
    assert.match(io.lines.at(-1) ?? '', new RegExp(`Wrote ${files.length} tests with ${steps} plain-English steps\\. Compile them`));
    const cashOut = imported.get('payments.cash-out');
    assert.ok(cashOut?.teardown.some((s) => s.id === 'reverse'), 'teardown stays teardown');
    assert.match(String(cashOut?.data), /examples\/flows\/payments\/datasets\/subscribers\.yaml#active_wallet$/, 'the data file is found from the new folder');
    assert.ok(io.lines.some((l) => /cash-out\.flow\.yaml \(settings kept from examples\/flows\/payments\/cash-out\.flow\.yaml\)/.test(l)));

    const check = fakeIo(dir);
    const code = await main(['validate', 'round-trip'], check);
    assert.notEqual(code, EXIT.failed, `the imported flows are valid: ${check.errors.join('\n')}`);
  });

  it('reads a tester-written sheet: columns in any order, blank Test cells, made-up ids and the expected result', async () => {
    const rows = [
      ['Channel', 'Step', 'Test', 'What it does', 'Expected result', 'Part'],
      ['USSD', 'The customer dials *123#', 'Agent cash-out (KE)', '', 'The menu shows Withdraw', ''],
      ['ussd', 'The customer dials *123#', '', 'Dial again and pick 2', '', 'steps'],
      ['Database', 'The balance goes down', '', 'Read the wallet', 'It is 500 less', 'Teardown'],
      ['', '', '', '', '', ''],
      ['API', 'Ask for the balance', 'Balance check', '', '', ''],
    ];
    await writeFile(join(dir, 'tester.xlsx'), writeXlsx([{ name: 'Plan', rows }]));
    const io = fakeIo(dir);
    assert.equal(await main(['import', 'tester.xlsx', '--out', 'tester'], io), EXIT.ok, io.errors.join('\n'));
    assert.deepEqual((await readdir(join(dir, 'tester'))).sort(), ['agent-cash-out-ke.flow.yaml', 'balance-check.flow.yaml']);
    const text = await readFile(join(dir, 'tester', 'agent-cash-out-ke.flow.yaml'), 'utf8');
    assert.match(text, /^# Imported from tester\.xlsx with cw import\. The steps are plain English: compile them with cw author\./);
    const flow = parseFlow(text).flow;
    assert.equal(flow?.flow, 'Agent cash-out (KE)');
    assert.deepEqual(flow?.steps, [
      { id: 'the_customer_dials_123', name: 'The customer dials *123#', channel: 'ussd', intent: 'The customer dials *123#', expected: 'The menu shows Withdraw' },
      { id: 'the_customer_dials_123_2', name: 'The customer dials *123#', channel: 'ussd', intent: 'Dial again and pick 2' },
    ]);
    assert.deepEqual(flow?.teardown, [{ id: 'the_balance_goes_down', name: 'The balance goes down', channel: 'db', intent: 'Read the wallet', expected: 'It is 500 less' }]);
  });

  it('names each row it cannot use and still writes the tests it can', async () => {
    const rows = [
      [...SHEET_COLUMNS],
      ['Good', '', '', '', 'Open the page', '', 'Web'],
      ['', '', '', '', 'Send a fax', '', 'Fax'],
      ['', '', '', 'Later', 'Wait', '', 'API'],
      ['', '', '', '', '', '', 'API'],
      ['Bad id', 'Payments.Cash', '', '', 'Pay', '', 'API'],
      ['Twice', '', '', '', 'One', 'same', 'API'],
      ['', '', '', '', 'Two', 'same', 'API'],
      ['Only cleanup', '', '', 'Teardown', 'Tidy up', '', 'Database'],
    ];
    await writeFile(join(dir, 'mixed.xlsx'), writeXlsx([{ name: 'Tests', rows }]));
    const io = fakeIo(dir);
    assert.equal(await main(['import', 'mixed.xlsx', '--out', 'mixed'], io), EXIT.failed);
    const said = io.errors.join('\n');
    assert.match(said, /mixed\.xlsx \(Tests\) row 3: "Fax" is not a channel\. Use one of Web, API, Database/);
    assert.match(said, /row 4: "Later" is not a part\. Use Setup, Steps or Teardown/);
    assert.match(said, /row 5: This row has no Step\./);
    assert.match(said, /row 6: Test id "Payments\.Cash" is not a flow id\./);
    assert.match(said, /row 8: Step id "same" is used twice in twice\./);
    assert.match(said, /row 9: only-cleanup has no rows in the Steps part/);
    assert.deepEqual((await readdir(join(dir, 'mixed'))).sort(), ['good.flow.yaml', 'twice.flow.yaml']);
  });

  it('refuses files that exist unless --force, and says what is wrong with the command', async () => {
    const io = fakeIo(dir);
    assert.equal(await main(['import', 'tester.xlsx', '--out', 'tester'], io), EXIT.usage);
    assert.match(io.errors[0] ?? '', /These files already exist: tester\/agent-cash-out-ke\.flow\.yaml, tester\/balance-check\.flow\.yaml\. Choose another folder, or add --force/);
    assert.equal(await main(['import', 'tester.xlsx', '--out', 'tester', '--force'], fakeIo(dir)), EXIT.ok);

    const cases: [string[], RegExp][] = [
      [['import', '--out', 'x'], /Say which sheet to read/],
      [['import', 'tests.csv', '--out', 'x'], /reads Excel files ending in \.xlsx; got "tests\.csv"/],
      [['import', 'tester.xlsx'], /Say which folder to write the tests to with --out/],
      [['import', 'missing.xlsx', '--out', 'x'], /missing\.xlsx does not exist/],
      [['import', 'tester.xlsx', '--out', 'x', '--sheet', 'Nope'], /has no sheet named "Nope"\. Its sheets: Plan\./],
    ];
    for (const [args, message] of cases) {
      const c = fakeIo(dir);
      assert.equal(await main(args, c), EXIT.usage, args.join(' '));
      assert.match(c.errors[0] ?? '', message);
    }
    await writeFile(join(dir, 'fake.xlsx'), 'Test,Step\n');
    const fake = fakeIo(dir);
    assert.equal(await main(['import', 'fake.xlsx', '--out', 'x'], fake), EXIT.usage);
    assert.match(fake.errors[0] ?? '', /could not be read as an Excel workbook .* save it as \.xlsx again/);
    await writeFile(join(dir, 'headings.xlsx'), writeXlsx([{ name: 'Tests', rows: [['Name', 'Step']] }]));
    const headings = fakeIo(dir);
    assert.equal(await main(['import', 'headings.xlsx', '--out', 'x'], headings), EXIT.failed);
    assert.match(headings.errors[0] ?? '', /row 1: The first row needs the headings Test, Channel\./);
  });
});
