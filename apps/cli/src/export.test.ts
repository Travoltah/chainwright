import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { flowRows, rowCells, SHEET_COLUMNS } from '@chainwright/flow-schema';
import { loadFlowFile } from './flows.js';
import { EXIT, main, type Io } from './main.js';
import { findFlowFiles } from './shared.js';
import { columnName, readXlsx, unzip, writeXlsx, zip } from './xlsx.js';

const repo = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

function fakeIo(cwd: string): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env: {}, cwd, color: false };
}

let dir = '';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-export-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('xlsx files', () => {
  it('read back the cells they were written with, odd text included', () => {
    const rows = [['Test', 'Step'], ['Cash-out', 'Dial *123# & <confirm> "PIN" é ✓'], ['', 'line one\nline two'], ['a\u0001b']];
    const sheets = readXlsx(writeXlsx([{ name: 'Tests', rows, widths: [10, 20] }, { name: 'Second', rows: [['x']] }]));
    assert.deepEqual(sheets.map((s) => s.name), ['Tests', 'Second']);
    assert.deepEqual(sheets[0]?.rows, [['Test', 'Step'], ['Cash-out', 'Dial *123# & <confirm> "PIN" é ✓'], ['', 'line one\nline two'], ['ab']], 'control characters XML refuses are dropped');
    assert.deepEqual([columnName(0), columnName(25), columnName(26), columnName(701)], ['A', 'Z', 'AA', 'ZZ']);
  });

  it('read what Excel writes back: shared strings, rich text, numbers, booleans and gaps', () => {
    const parts = new Map(unzip(writeXlsx([{ name: 'Tests', rows: [['x']] }])));
    parts.set('xl/sharedStrings.xml', Buffer.from('<sst><si><t>Test</t></si><si><r><rPr><b/></rPr><t>Rich</t></r><r><t xml:space="preserve"> text &amp; more</t></r></si></sst>'));
    parts.set(
      'xl/worksheets/sheet1.xml',
      Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="A3"><v>42</v></c><c r="B3" t="b"><v>1</v></c><c r="D3" t="str"><v>formula &lt;out&gt;</v></c><c r="E3" s="2"/></row></sheetData></worksheet>'),
    );
    const [sheet] = readXlsx(zip([...parts].map(([name, data]) => ({ name, data }))));
    assert.deepEqual(sheet?.rows, [['Test', '', 'Rich text & more'], [], ['42', 'TRUE', '', 'formula <out>']]);
  });

  it('say plainly when a file is not a workbook', () => {
    assert.throws(() => readXlsx(Buffer.from('name,step\n')), /not an Excel workbook \(\.xlsx\)/);
    assert.throws(() => writeXlsx([{ name: 'a/b', rows: [] }]), /cannot be a sheet name/);
  });
});

describe('cw export (15.1)', () => {
  it('writes the example flows one row per step, and reading the file back gives the same cells (the 15.1 done-when)', async () => {
    const io = fakeIo(repo);
    const out = join(dir, 'examples.xlsx');
    assert.equal(await main(['export', 'examples/flows', 'examples/demo/flows', '--out', out], io), EXIT.ok, io.errors.join('\n'));
    const files = await findFlowFiles(['examples/flows', 'examples/demo/flows'], repo);
    const expected: string[][] = [[...SHEET_COLUMNS]];
    let steps = 0;
    for (const f of files) {
      const l = await loadFlowFile(f, io);
      assert.ok(l.flow, l.rel);
      const flow = l.flow;
      for (const r of flowRows(flow, l.rel)) expected.push(rowCells(r).map((c) => c));
      steps += [...(flow.setup ?? []), ...flow.steps, ...(flow.teardown ?? [])].length;
    }
    assert.match(io.lines[0] ?? '', new RegExp(`Wrote .*examples\\.xlsx: ${files.length} tests, ${steps} steps, one row per step\\.`));
    const [sheet] = readXlsx(await readFile(out));
    assert.equal(sheet?.name, 'Tests');
    // Empty cells at the end of a row are not stored, so compare without them.
    const trim = (r: string[]) => { const c = [...r]; while (c.length && c[c.length - 1] === '') c.pop(); return c; };
    assert.deepEqual(sheet?.rows, expected.map(trim));
    assert.equal(sheet?.rows.length, steps + 1, 'a header and one row per step');
    const cashOut = sheet?.rows.find((r) => r[1] === 'payments.cash-out' && r[5] === 'reverse' && r[3] === 'Teardown');
    assert.ok(cashOut, 'the cash-out flow is in the sheet');
  });

  it('describes checks when a step has no expected result, and uses expected when it has one', async () => {
    await writeFile(
      join(dir, 'mixed.flow.yaml'),
      'flow: Mixed\nid: test.mixed\nsteps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "http://x" }\n    assert: { status: 200, body.state: "not:FAILED", body.ref: exists, body.amount: "gte:500" }\n  - id: plain\n    name: The balance goes down\n    channel: db\n    intent: Read the balance\n    expected: The balance is 500 less\n',
    );
    const io = fakeIo(dir);
    assert.equal(await main(['export', 'mixed.flow.yaml', '--out', 'mixed.xlsx'], io), EXIT.ok, io.errors.join('\n'));
    const rows = readXlsx(await readFile(join(dir, 'mixed.xlsx')))[0]?.rows ?? [];
    assert.deepEqual(rows[1], ['Mixed', 'test.mixed', 'mixed.flow.yaml', 'Steps', 'The service answers', 'call', 'API', '', 'status is 200; body.state is not FAILED; body.ref exists; body.amount is at least 500']);
    assert.deepEqual(rows[2], ['Mixed', 'test.mixed', 'mixed.flow.yaml', 'Steps', 'The balance goes down', 'plain', 'Database', 'Read the balance', 'The balance is 500 less']);
  });

  it('leaves out files with mistakes and says so, and refuses a wrong or existing --out', async () => {
    await writeFile(join(dir, 'broken.flow.yaml'), 'flow: Broken\nsteps: 3\n');
    const io = fakeIo(dir);
    assert.equal(await main(['export', 'mixed.flow.yaml', 'broken.flow.yaml', '--out', 'both.xlsx'], io), EXIT.failed);
    assert.match(io.errors.join('\n'), /broken\.flow\.yaml has mistakes, so it is left out of the sheet/);
    assert.equal(readXlsx(await readFile(join(dir, 'both.xlsx')))[0]?.rows.length, 3);
    const again = fakeIo(dir);
    assert.equal(await main(['export', 'mixed.flow.yaml', '--out', 'both.xlsx'], again), EXIT.usage);
    assert.match(again.errors[0] ?? '', /both\.xlsx already exists\. Choose another name, or add --force/);
    assert.equal(await main(['export', 'mixed.flow.yaml', '--out', 'both.xlsx', '--force'], fakeIo(dir)), EXIT.ok);
    const wrong = fakeIo(dir);
    assert.equal(await main(['export', '--out', 'tests.csv'], wrong), EXIT.usage);
    assert.match(wrong.errors[0] ?? '', /must name an Excel file ending in \.xlsx/);
    const none = fakeIo(dir);
    assert.equal(await main(['export', 'mixed.flow.yaml'], none), EXIT.usage);
    assert.match(none.errors[0] ?? '', /Say where to write the sheet with --out/);
  });
});
