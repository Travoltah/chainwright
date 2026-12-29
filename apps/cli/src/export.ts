/** cw export [paths...] --out <file.xlsx> (build plan 15.1): the flows as a sheet business testers can read. */
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { flowRows, rowCells, SHEET_COLUMNS } from '@chainwright/flow-schema';
import { DEFAULT_DATA_SETS, loadFlowFile } from './flows.js';
import { EXIT, UsageError, describeIssue, findFlowFiles, paint, type Io } from './shared.js';
import { writeXlsx } from './xlsx.js';

/** Column widths in characters, in SHEET_COLUMNS order. */
const WIDTHS = [28, 22, 30, 10, 40, 16, 12, 60, 50];

export async function exportCommand(args: string[], io: Io): Promise<number> {
  const paths: string[] = [];
  let out: string | undefined;
  let force = false;
  let dataSets = DEFAULT_DATA_SETS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--out') {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError('--out needs a file name, e.g. --out tests.xlsx');
      out = v;
    } else if (a === '--force') force = true;
    else if (a === '--data-sets') {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError('--data-sets needs a folder, e.g. --data-sets test-data');
      dataSets = v;
    } else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else paths.push(a);
  }
  if (!out) throw new UsageError('Say where to write the sheet with --out, e.g. cw export flows --out tests.xlsx');
  if (!/\.xlsx$/i.test(out)) throw new UsageError(`--out must name an Excel file ending in .xlsx; got "${out}".`);
  const target = resolve(io.cwd, out);
  if (existsSync(target) && !force) throw new UsageError(`${out} already exists. Choose another name, or add --force to replace it.`);

  const targets = paths.length ? paths : ['.'];
  const files = await findFlowFiles(targets, io.cwd);
  if (files.length === 0) {
    io.err(`No *.flow.yaml files found in: ${targets.join(', ')}`);
    return EXIT.usage;
  }
  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, io, dataSets)));
  const rows: string[][] = [[...SHEET_COLUMNS]];
  let left = 0;
  let steps = 0;
  for (const l of loaded) {
    const errors = l.issues.filter((i) => i.level === 'error');
    if (!l.flow || errors.length > 0) {
      left += 1;
      io.err(`${paint(io, 31, '✗')} ${l.rel} has mistakes, so it is left out of the sheet. Fix them (cw validate ${l.rel}) and export again.`);
      for (const i of errors) io.err(describeIssue(l.rel, i, io));
      continue;
    }
    const flowRowsHere = flowRows(l.flow, l.rel);
    steps += flowRowsHere.length;
    for (const r of flowRowsHere) rows.push(rowCells(r));
  }
  const tests = loaded.length - left;
  if (tests === 0) {
    io.err('No test could be exported.');
    return EXIT.failed;
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, writeXlsx([{ name: 'Tests', rows, widths: WIDTHS }]));
  io.out(`${paint(io, 32, '✓')} Wrote ${out}: ${tests} ${tests === 1 ? 'test' : 'tests'}, ${steps} ${steps === 1 ? 'step' : 'steps'}, one row per step.`);
  return left > 0 ? EXIT.failed : EXIT.ok;
}
