/**
 * cw import <sheet.xlsx> --out <folder> (build plan 15.1b): tests from a sheet, as flows with plain-English steps
 * (name, intent, expected) for `cw author` to compile.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseFlow, sheetTests, type Flow, type SheetTest } from '@chainwright/flow-schema';
import { stringify } from 'yaml';
import { loadFlowFile } from './flows.js';
import { EXIT, UsageError, describeIssue, paint, type Io } from './shared.js';
import { readXlsx } from './xlsx.js';

/** A flow as YAML, in the order people read it, leaving out empty settings and parts. */
export function flowYaml(flow: Flow, from: string): string {
  const doc: Record<string, unknown> = { flow: flow.flow, id: flow.id };
  if (flow.description) doc.description = flow.description;
  if (flow.tags.length) doc.tags = flow.tags;
  if (flow.requirement) doc.requirement = flow.requirement;
  if (flow.data !== undefined) doc.data = flow.data;
  if (flow.parallelRows !== undefined) doc.parallelRows = flow.parallelRows;
  if (Object.keys(flow.context).length) doc.context = flow.context;
  if (flow.setup.length) doc.setup = flow.setup;
  doc.steps = flow.steps;
  if (flow.teardown.length) doc.teardown = flow.teardown;
  return `# Imported from ${from} with cw import. The steps are plain English: compile them with cw author.\n${stringify(doc, { lineWidth: 0 })}`;
}

/** File names for the tests: the sheet's File name when it is free, else <id>.flow.yaml. */
function fileNames(tests: SheetTest[]): string[] {
  const taken = new Set(tests.map((t) => `${t.flow.id}.flow.yaml`));
  const used = new Set<string>();
  return tests.map((t) => {
    const own = `${t.flow.id}.flow.yaml`;
    const name = t.file && !used.has(t.file) && (t.file === own || !taken.has(t.file)) ? t.file : own;
    used.add(name);
    return name;
  });
}

/** Inside the folder (or the folder itself), so a sheet cannot point cw import at files elsewhere. */
const inside = (folder: string, path: string): boolean => {
  const r = relative(folder, path);
  return !r.startsWith('..') && !isAbsolute(r);
};

/**
 * The sheet has no room for a test's settings, so when its File names the flow it came from (same id, in the folder
 * cw import runs in), keep that flow's description, tags, requirement, data and context. A data file is found from
 * the new file's folder.
 */
async function keepSettings(test: SheetTest, target: string, io: Io): Promise<boolean> {
  if (!test.source) return false;
  const original = resolve(io.cwd, test.source);
  if (!inside(io.cwd, original) || !existsSync(original)) return false;
  const loaded = await loadFlowFile(original, { ...io, out: () => {}, err: () => {} });
  const from = loaded.flow;
  if (!from || from.id !== test.flow.id) return false;
  let data = from.data;
  if (typeof data === 'string') {
    const [file = '', set] = data.split('#');
    const moved = relative(dirname(target), resolve(dirname(original), file)).replace(/\\/g, '/');
    data = set === undefined ? moved : `${moved}#${set}`;
  }
  Object.assign(test.flow, {
    description: from.description,
    tags: from.tags,
    requirement: from.requirement,
    data,
    parallelRows: from.parallelRows,
    context: from.context,
  });
  return true;
}

export async function importCommand(args: string[], io: Io): Promise<number> {
  let sheetFile: string | undefined;
  let out: string | undefined;
  let sheetName: string | undefined;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (what: string): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs ${what}`);
      return v;
    };
    if (a === '--out') out = value('a folder, e.g. --out flows');
    else if (a === '--sheet') sheetName = value('a sheet name, e.g. --sheet Tests');
    else if (a === '--force') force = true;
    else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else if (sheetFile === undefined) sheetFile = a;
    else throw new UsageError('cw import reads one sheet at a time.');
  }
  if (!sheetFile) throw new UsageError('Say which sheet to read, e.g. cw import tests.xlsx --out flows');
  if (!/\.xlsx$/i.test(sheetFile)) throw new UsageError(`cw import reads Excel files ending in .xlsx; got "${sheetFile}". Save the sheet as an Excel workbook first.`);
  if (!out) throw new UsageError('Say which folder to write the tests to with --out, e.g. cw import tests.xlsx --out flows');

  const source = resolve(io.cwd, sheetFile);
  if (!existsSync(source)) throw new UsageError(`${sheetFile} does not exist. Check the name and the folder you are in.`);
  let sheets;
  try {
    sheets = readXlsx(await readFile(source));
  } catch (e) {
    throw new UsageError(`${sheetFile} could not be read as an Excel workbook (${(e as Error).message}). Open it in Excel and save it as .xlsx again.`);
  }
  const sheet = sheetName ? sheets.find((s) => s.name === sheetName) : (sheets.find((s) => s.name === 'Tests') ?? sheets[0]);
  if (!sheet) {
    throw new UsageError(sheetName ? `${sheetFile} has no sheet named "${sheetName}". Its sheets: ${sheets.map((s) => s.name).join(', ')}.` : `${sheetFile} has no sheets.`);
  }

  const { tests, problems } = sheetTests(sheet.rows);
  const where = `${basename(sheetFile)} (${sheet.name})`;
  for (const p of problems) io.err(`${paint(io, 31, '✗')} ${where} row ${p.row}: ${p.message}`);
  if (tests.length === 0) {
    io.err('No test could be imported.');
    return EXIT.failed;
  }

  const folder = resolve(io.cwd, out);
  const names = fileNames(tests);
  const targets = names.map((n) => join(folder, n));
  const there = targets.filter((t) => existsSync(t));
  if (there.length > 0 && !force) {
    const list = there.map((t) => relative(io.cwd, t).replace(/\\/g, '/')).join(', ');
    throw new UsageError(`These files already exist: ${list}. Choose another folder, or add --force to replace them.`);
  }

  await mkdir(folder, { recursive: true });
  let steps = 0;
  let bad = 0;
  for (const [i, test] of tests.entries()) {
    const target = targets[i] ?? '';
    const rel = relative(io.cwd, target).replace(/\\/g, '/');
    const kept = await keepSettings(test, target, io);
    const yaml = flowYaml(test.flow, basename(sheetFile));
    await writeFile(target, yaml);
    steps += test.flow.setup.length + test.flow.steps.length + test.flow.teardown.length;
    const errors = parseFlow(yaml).issues.filter((x) => x.level === 'error');
    if (errors.length > 0) {
      bad += 1;
      io.err(`${paint(io, 31, '✗')} ${rel} (from row ${test.row}) has mistakes. Fix them in the file or the sheet, then check with cw validate ${rel}.`);
      for (const x of errors) io.err(describeIssue(rel, x, io));
      continue;
    }
    io.out(`${paint(io, 32, '✓')} ${rel}${kept ? ` (settings kept from ${test.source})` : ''}`);
  }
  io.out(
    `Wrote ${tests.length} ${tests.length === 1 ? 'test' : 'tests'} with ${steps} plain-English ${steps === 1 ? 'step' : 'steps'}. ` +
      `Compile them into runnable steps with: cw author <file>`,
  );
  return problems.length > 0 || bad > 0 ? EXIT.failed : EXIT.ok;
}
