/**
 * cw run <file | folder>... [options]
 * One flow file without tag filters runs as a single flow; anything else runs as a suite.
 */
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  MAX_PARALLEL_ROWS,
  describeMissingDataKey,
  describeTagFilter,
  findMissingDataKeys,
  flowUsesGenerators,
  isDataPool,
  isDataQuery,
  isDataSetRef,
  findDataSecretProblems,
  isEmptyTagFilter,
  matchesTags,
  parseTagFilter,
  referencedDataKeys,
  type DataRow,
  type Flow,
  type TagFilter,
} from '@chainwright/flow-schema';
import {
  MAX_PARALLEL_FLOWS,
  createDefaultAdapters,
  fileBaselines,
  isValidSeed,
  SEED_RULE,
  runFlow,
  runFlowForRows,
  loadQueryRows,
  poolUseOf,
  runSuite,
  toJUnitXml,
  type AdapterRegistry,
  type DatasetRunResult,
  type RowEvent,
  type RowRef,
  type RunEvent,
  type RunResult,
  type RunStatus,
  type StepStatus,
  type SuiteEntry,
  type SuiteProblem,
  type SuiteRunResult,
} from '@chainwright/engine';
import { hasRecordings, writeEvidence } from './evidence.js';
import { DEFAULT_DATA_SETS, loadFlowFile, summariseErrors } from './flows.js';
import {
  EXIT,
  UsageError,
  colourOf,
  describeIssue,
  emptyEnvFile,
  exitFor,
  findFlowFiles,
  isFile,
  loadDataset,
  loadEnvFile,
  paint,
  seconds as secondsInWords,
  secretsFromEnv,
  stepLine,
  type EnvFile,
  type Io,
} from './shared.js';

interface RunArgs {
  paths: string[];
  envFile?: string;
  junit?: string;
  json: boolean;
  data?: string;
  row?: number;
  parallelRows?: number;
  parallelFlows?: number;
  tags: string[];
  excludeTags: string[];
  failFast: boolean;
  headed: boolean;
  /** Write the screenshots of visual checks that differ or have no baseline as new baselines (build plan 16.1). */
  updateScreenshots: boolean;
  evidence?: string;
  /** Overrides web.video and web.trace from the environment file. */
  video?: RecordMode;
  trace?: RecordMode;
  /** The seed for generated values (`${gen.*}`, ADR 0047); a new one when not given. */
  seed?: string;
  /** The folder of data set files for `data: { set }` (ADR 0047). */
  dataSets: string;
}

const RECORD_MODES = ['off', 'on-failure', 'on'] as const;
type RecordMode = (typeof RECORD_MODES)[number];

function recordMode(option: string, v: string): RecordMode {
  if ((RECORD_MODES as readonly string[]).includes(v)) return v as RecordMode;
  throw new UsageError(`${option} needs off, on-failure or on; got "${v}"`);
}

export function parseRunArgs(args: string[]): RunArgs {
  const out: RunArgs = { paths: [], json: false, tags: [], excludeTags: [], failFast: false, headed: false, updateScreenshots: false, dataSets: DEFAULT_DATA_SETS };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (what: string): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs ${what}`);
      return v;
    };
    if (a === '--env-file') out.envFile = value('a file name');
    else if (a === '--junit') out.junit = value('a file name');
    else if (a === '--data') out.data = value('a dataset file, e.g. datasets/qa.csv');
    else if (a === '--row') {
      const v = value('a row number, e.g. --row 3');
      const row = Number(v);
      if (!Number.isInteger(row) || row < 1) throw new UsageError(`--row needs a row number of 1 or more; got "${v}"`);
      out.row = row;
    } else if (a === '--parallel-rows') {
      const v = value('how many rows may run at once, e.g. --parallel-rows 4');
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > MAX_PARALLEL_ROWS) {
        throw new UsageError(`--parallel-rows needs a whole number from 1 to ${MAX_PARALLEL_ROWS}; got "${v}"`);
      }
      out.parallelRows = n;
    } else if (a === '--parallel-flows') {
      const v = value('how many flows may run at once, e.g. --parallel-flows 4');
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > MAX_PARALLEL_FLOWS) {
        throw new UsageError(`--parallel-flows needs a whole number from 1 to ${MAX_PARALLEL_FLOWS}; got "${v}"`);
      }
      out.parallelFlows = n;
    } else if (a === '--tags') out.tags.push(value('a list of tags, e.g. --tags smoke,payments'));
    else if (a === '--exclude-tags') out.excludeTags.push(value('a list of tags, e.g. --exclude-tags wip'));
    else if (a === '--seed') {
      const v = value('a seed, e.g. --seed 3f9a1c0b7e2d4a65');
      if (!isValidSeed(v)) throw new UsageError(`--seed: ${SEED_RULE}; got "${v}"`);
      out.seed = v;
    } else if (a === '--data-sets') out.dataSets = value('a folder, e.g. --data-sets test-data');
    else if (a === '--json') out.json = true;
    else if (a === '--fail-fast') out.failFast = true;
    else if (a === '--headed') out.headed = true;
    else if (a === '--update-screenshots') out.updateScreenshots = true;
    else if (a === '--evidence') out.evidence = value('a folder, e.g. --evidence reports/evidence');
    else if (a === '--video') out.video = recordMode(a, value('off, on-failure or on, e.g. --video on-failure'));
    else if (a === '--trace') out.trace = recordMode(a, value('off, on-failure or on, e.g. --trace on-failure'));
    else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else out.paths.push(a);
  }
  if (out.paths.length === 0) {
    throw new UsageError('cw run needs a flow file or folder, for example: cw run flows/ --tags smoke');
  }
  return out;
}

export async function runCommand(args: string[], io: Io): Promise<number> {
  const opts = parseRunArgs(args);
  const filter = parseTagFilter(opts.tags, opts.excludeTags);
  const single = opts.paths.length === 1 && isEmptyTagFilter(filter) && (await isFile(opts.paths[0] ?? '', io.cwd));
  if (!single && (opts.data || opts.row !== undefined)) {
    throw new UsageError('--data and --row work with one flow file. Run that file on its own to use them');
  }
  const envFile = opts.envFile ? await loadEnvFile(opts.envFile, io.cwd) : emptyEnvFile();
  const secrets = secretsFromEnv(io.env);
  const web = {
    ...envFile.web,
    ...(opts.headed ? { headless: false } : {}),
    ...(opts.video ? { video: opts.video } : {}),
    ...(opts.trace ? { trace: opts.trace } : {}),
  };
  const adapters = createDefaultAdapters({ databases: envFile.databases, secrets, web, ussd: envFile.ussd, sms: envFile.sms, mobile: envFile.mobile, perf: envFile.perf });
  try {
    return single
      ? await runSingle(opts, envFile, secrets, adapters, io)
      : await runMany(opts, filter, envFile, secrets, adapters, io);
  } finally {
    await adapters.close();
  }
}

function warnMissingColumns(flow: Flow, rows: DataRow[], numbers: number[], defaults: DataRow, io: Io, indent = ''): void {
  for (const m of findMissingDataKeys(rows, referencedDataKeys(flow), defaults)) {
    const row = numbers[m.row - 1] ?? m.row;
    const label = m.label === `row ${m.row}` ? `row ${row}` : m.label;
    io.err(`${indent}${paint(io, 33, 'warning')}  ${describeMissingDataKey({ ...m, row, label })}`);
  }
}

/** How many rows of this flow run at once: --parallel-rows, else the flow's parallelRows, else 1. */
function rowsAtOnce(flow: Flow, opts: RunArgs): number {
  return opts.parallelRows ?? flow.parallelRows ?? 1;
}

/**
 * Prints each row's heading, step lines and result. Rows that run at the same time would mix their step lines,
 * so while rows run together each row's lines are held and printed in one block when the row ends.
 */
class RowPrinter {
  private readonly held = new Map<number, string[]>();
  /** Set per flow: whether its rows run at the same time. */
  parallel = false;

  constructor(
    private readonly io: Io,
    private readonly indent: string,
    /** Where finished lines go: the terminal, or the block of a flow that runs alongside others. */
    private readonly write: (text: string) => void = (text) => io.out(text),
  ) {}

  readonly onRow = (e: RowEvent): void => {
    if (e.type === 'row:start') {
      // Row 0 is a pool run that got no row; its label says so.
      const heading = `\n${this.indent}${paint(this.io, 1, e.row > 0 ? `Row ${e.row}: ${e.label}` : e.label)}`;
      if (this.parallel) this.held.set(e.row, [heading]);
      else this.write(heading);
      return;
    }
    for (const line of this.held.get(e.run.row) ?? []) this.write(line);
    this.held.delete(e.run.row);
    if (e.run.result.error) this.write(`${this.indent}  ${paint(this.io, 31, '✗')} ${e.run.result.error}`);
    this.write(`${this.indent}  ${paint(this.io, colourOf(e.run.result.status), `→ ${e.run.result.status}`)}`);
  };

  line(text: string, row: RowRef | undefined): void {
    const held = row ? this.held.get(row.row) : undefined;
    if (held) held.push(text);
    else this.write(text);
  }
}

function rowSummary(result: DatasetRunResult): string {
  const by = (s: RunStatus): number => result.rows.filter((r) => r.result.status === s).length;
  return `${by('passed')} of ${result.rows.length} row(s) passed, ${by('failed')} failed, ${by('incomplete')} incomplete`;
}

function stepSummary(result: RunResult): string {
  const n = (s: StepStatus): number => result.steps.filter((r) => r.status === s).length;
  return `${n('passed')} passed, ${n('failed') + n('error')} failed, ${n('not_compiled')} not compiled, ${n('skipped')} skipped`;
}

async function finish(
  report: RunResult | DatasetRunResult | SuiteRunResult,
  opts: RunArgs,
  io: Io,
  generated = false,
): Promise<number> {
  // Only flows with generated values need the seed to be rerun the same way (ADR 0047).
  if (generated && !opts.json && report.seed) io.out(`Seed ${report.seed}: run again with --seed ${report.seed} for the same generated values.`);
  if (opts.junit) {
    await writeFile(resolve(io.cwd, opts.junit), toJUnitXml(report), 'utf8');
    if (!opts.json) io.out(`JUnit report written to ${opts.junit}`);
  }
  if (opts.evidence) {
    const count = await writeEvidence(report, opts.evidence, io.cwd);
    if (!opts.json) io.out(`Evidence: ${count} file(s) written to ${opts.evidence}`);
  } else if (!opts.json && hasRecordings(report)) {
    io.out('Browser videos and traces were recorded but not saved. Add --evidence <folder> to save them as files.');
  }
  if (opts.json) io.out(JSON.stringify(report, null, 2));
  return exitFor(report.status);
}

/** One flow file: the step list (grouped per row when it has a dataset). */
async function runSingle(
  opts: RunArgs,
  envFile: EnvFile,
  secrets: Record<string, string>,
  adapters: AdapterRegistry,
  io: Io,
): Promise<number> {
  const loaded = await loadFlowFile(resolve(io.cwd, opts.paths[0] ?? ''), io, opts.dataSets);
  for (const i of loaded.issues) io.err(describeIssue(loaded.rel, i, io));
  if (!loaded.flow) {
    io.err(`${loaded.rel} has errors; fix them before running (see cw validate).`);
    return EXIT.failed;
  }
  const flow = loaded.flow;

  let rows = loaded.rows;
  if (opts.data) {
    try {
      rows = await loadDataset(opts.data, io.cwd);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
    const problems = findDataSecretProblems(rows, opts.data);
    if (problems.length > 0) throw new UsageError(problems.map((p) => p.message).join('\n'));
  } else if ((isDataSetRef(flow.data) || isDataPool(flow.data)) && !rows) {
    io.err(`${paint(io, 31, '✗')} ${loaded.rel} can't run: ${missingDataSetOf(flow, opts.dataSets)}`);
    return EXIT.failed;
  } else if (isDataQuery(flow.data)) {
    try {
      rows = await loadQueryRows(flow, { adapters, env: envFile.env, secrets });
    } catch (e) {
      io.err(`${paint(io, 31, '✗')} ${loaded.rel} can't run: ${(e as Error).message}`);
      return EXIT.failed;
    }
  }
  // --data replaces the flow's data:, pool included; otherwise a pool's rows are leased, `take` runs in all.
  const pool = opts.data ? undefined : poolUseOf(flow);
  let numbers = rows?.map((_, i) => i + 1) ?? [];
  if (opts.row !== undefined && pool) {
    throw new UsageError(`--row does not apply to a pool: each run of ${loaded.rel} leases whichever row of "${pool.name}" is free`);
  }
  if (opts.row !== undefined) {
    if (!rows) throw new UsageError('--row needs a dataset: give the flow a data: section or use --data');
    const picked = rows[opts.row - 1];
    if (!picked) throw new UsageError(`--row ${opts.row} is out of range; the dataset has ${rows.length} row(s)`);
    rows = [picked];
    numbers = [opts.row];
  }
  if (rows) warnMissingColumns(flow, rows, numbers, envFile.data, io);

  const quiet = opts.json;
  const runs = pool ? pool.take : (rows?.length ?? 1);
  const concurrency = rows ? Math.min(rowsAtOnce(flow, opts), runs) : 1;
  const atOnce = concurrency > 1 ? `, ${concurrency} at a time` : '';
  const what = pool ? `${runs} run(s) on rows leased from the pool "${pool.name}"` : `${runs} data row(s)`;
  if (!quiet) io.out(`Running ${paint(io, 1, flow.flow)} (${loaded.rel}${rows ? `, ${what}${atOnce}` : ''})`);
  const indent = rows ? '  ' : '';
  const printer = new RowPrinter(io, '');
  printer.parallel = concurrency > 1;
  const onEvent = (e: RunEvent, row?: RowRef): void => {
    if (!quiet && e.type === 'step:end') printer.line(stepLine(e.result, io, indent), row);
  };
  const common = {
    env: envFile.env,
    data: envFile.data,
    secrets,
    adapters,
    onEvent,
    file: loaded.rel,
    baselines: fileBaselines(io.cwd, { update: opts.updateScreenshots }),
    ...(opts.seed ? { seed: opts.seed } : {}),
  };
  const generated = flowUsesGenerators(flow);

  if (rows) {
    const result = await runFlowForRows(flow, rows, {
      ...common,
      rowNumbers: numbers,
      concurrency,
      onRow: quiet ? undefined : printer.onRow,
      ...(pool ? { pool, holder: loaded.rel } : {}),
    });
    if (!quiet) {
      io.out(`\n${paint(io, colourOf(result.status), `Run ${result.status}`)}: ${rowSummary(result)} in ${secondsInWords(result.durationMs)}`);
      const notPassed = result.rows.filter((r) => r.result.status !== 'passed');
      if (notPassed.length === 1 && !pool) io.out(`Rerun the row that did not pass with: --row ${notPassed[0]?.row}`);
    }
    return finish(result, opts, io, generated);
  }
  const result = await runFlow(flow, common);
  if (!quiet) io.out(`\n${paint(io, colourOf(result.status), `Run ${result.status}`)}: ${stepSummary(result)} in ${secondsInWords(result.durationMs)}`);
  return finish(result, opts, io, generated);
}

function missingDataSet(name: string, folder: string, kind = 'data set'): string {
  return `${kind} "${name}" is not in ${folder}. Add ${name}.csv, .yaml, .yml or .json there, or point --data-sets at the folder that has it`;
}

/** Why a flow whose data set or pool file is missing cannot run. */
function missingDataSetOf(flow: Flow, folder: string): string {
  if (isDataPool(flow.data)) return missingDataSet(flow.data.pool, folder, 'pool');
  return missingDataSet(isDataSetRef(flow.data) ? flow.data.set : '', folder);
}

/** True when the flow reads a data set or pool file that was not found. */
function lacksDataSet(l: { flow: Flow | undefined; rows?: DataRow[] }): boolean {
  return !!l.flow && (isDataSetRef(l.flow.data) || isDataPool(l.flow.data)) && !l.rows;
}

/** Several files, folders or a tag filter: a suite with one combined summary and report. */
async function runMany(
  opts: RunArgs,
  filter: TagFilter,
  envFile: EnvFile,
  secrets: Record<string, string>,
  adapters: AdapterRegistry,
  io: Io,
): Promise<number> {
  const files = await findFlowFiles(opts.paths, io.cwd);
  if (files.length === 0) {
    io.err(`No *.flow.yaml files found in: ${opts.paths.join(', ')}`);
    return EXIT.usage;
  }
  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, io, opts.dataSets)));

  // Broken files are reported and fail the suite; they cannot be filtered by tag because their tags are unknown.
  const problems: SuiteProblem[] = loaded.filter((l) => !l.flow).map((l) => ({ file: l.rel, message: summariseErrors(l) }));
  const selected = loaded.filter((l) => l.flow && matchesTags(l.flow.tags, filter));
  // A flow whose data set file is missing cannot run; the others still do.
  for (const l of selected) {
    if (l.flow && lacksDataSet(l)) problems.push({ file: l.rel, message: missingDataSetOf(l.flow, opts.dataSets) });
  }
  // Pool flows share one leaser (runSuite's), so parallel flows never hold the same row.
  const entries: SuiteEntry[] = selected
    .filter((l) => !lacksDataSet(l))
    .map((l) => {
      const pool = poolUseOf(l.flow as Flow);
      return {
        file: l.rel,
        flow: l.flow as Flow,
        rows: l.rows,
        rowNumbers: l.rows?.map((_, i) => i + 1),
        rowConcurrency: rowsAtOnce(l.flow as Flow, opts),
        ...(pool ? { pool } : {}),
      };
    });

  if (entries.length === 0 && problems.length === 0) {
    io.err(`No flows match ${describeTagFilter(filter)} (${files.length} flow file(s) checked). See them with: cw list ${opts.paths.join(' ')}`);
    return EXIT.usage;
  }

  // Datasets from a database query are read now, one flow at a time; a query that fails stops only its flow.
  for (const entry of [...entries]) {
    if (!isDataQuery(entry.flow.data)) continue;
    try {
      entry.rows = await loadQueryRows(entry.flow, { adapters, env: envFile.env, secrets });
      entry.rowNumbers = entry.rows.map((_, i) => i + 1);
    } catch (e) {
      problems.push({ file: entry.file, message: (e as Error).message });
      entries.splice(entries.indexOf(entry), 1);
    }
  }

  const quiet = opts.json;
  const name = isEmptyTagFilter(filter) ? 'chainwright' : describeTagFilter(filter);
  const flowsAtOnce = Math.max(1, Math.min(opts.parallelFlows ?? 1, entries.length));
  if (!quiet) {
    const atOnce = flowsAtOnce > 1 ? `, ${flowsAtOnce} at a time` : '';
    io.out(`Running ${entries.length} flow(s) matching ${describeTagFilter(filter)} from ${opts.paths.join(', ')}${atOnce}`);
    for (const p of problems) io.err(`${paint(io, 31, '✗')} ${p.file} can't run: ${p.message}`);
  }

  // Each flow's output: step lines are indented under their flow, and one level deeper under a dataset row.
  // Flows that run at the same time would mix their lines, so then each flow's output is held and printed in
  // one block when the flow ends (ADR 0036).
  interface FlowOutput {
    indent: string;
    printer: RowPrinter;
    held?: (() => void)[];
  }
  const outputs = new Map<number, FlowOutput>();
  const emit = (out: FlowOutput, print: () => void): void => {
    if (out.held) out.held.push(print);
    else print();
  };
  const result = await runSuite(entries, {
    baselines: fileBaselines(io.cwd, { update: opts.updateScreenshots }),
    name,
    env: envFile.env,
    data: envFile.data,
    secrets,
    adapters,
    failFast: opts.failFast,
    parallelFlows: flowsAtOnce,
    ...(opts.seed ? { seed: opts.seed } : {}),
    problems,
    onFlow: (e) => {
      if (quiet) return;
      if (e.type === 'flow:start') {
        const out: FlowOutput = {
          indent: e.entry.rows ? '    ' : '  ',
          printer: new RowPrinter(io, '  ', (text) => emit(out, () => io.out(text))),
          ...(flowsAtOnce > 1 ? { held: [] } : {}),
        };
        outputs.set(e.index, out);
        const runs = e.entry.pool ? e.entry.pool.take : (e.entry.rows?.length ?? 1);
        const concurrency = e.entry.rows ? Math.min(e.entry.rowConcurrency ?? 1, runs) : 1;
        out.printer.parallel = concurrency > 1;
        const atOnce = concurrency > 1 ? paint(io, 90, ` ${concurrency} rows at a time`) : '';
        emit(out, () => io.out(`\n${paint(io, 1, `[${e.index + 1}/${e.total}] ${e.entry.flow.flow}`)} ${paint(io, 90, `(${e.entry.file})`)}${atOnce}`));
        const { flow, rows, rowNumbers } = e.entry;
        if (rows) emit(out, () => warnMissingColumns(flow, rows, rowNumbers ?? [], envFile.data, io, '  '));
      } else {
        const out = outputs.get(e.index);
        if (!out) return;
        out.held ??= [];
        out.held.push(() => io.out(`  ${paint(io, colourOf(e.result.status), `→ ${e.result.status}`)} ${paint(io, 90, secondsInWords(e.result.durationMs))}`));
        for (const print of out.held) print();
        outputs.delete(e.index);
      }
    },
    onRow: (e, f) => {
      if (!quiet) outputs.get(f.index)?.printer.onRow(e);
    },
    onEvent: (e, row, f) => {
      const out = outputs.get(f.index);
      if (!quiet && out && e.type === 'step:end') out.printer.line(stepLine(e.result, io, out.indent), row);
    },
  });

  if (!quiet) printSuiteSummary(result, io);
  return finish(result, opts, io, entries.some((e) => flowUsesGenerators(e.flow)));
}

function printSuiteSummary(result: SuiteRunResult, io: Io): void {
  const SYM: Record<RunStatus, string> = { passed: '✓', failed: '✗', incomplete: '?' };
  io.out(`\n${paint(io, 1, 'Summary')}`);
  for (const f of result.flows) {
    io.out(`  ${paint(io, colourOf(f.status), `${SYM[f.status]} ${f.status.padEnd(10)}`)} ${f.flowName}  ${paint(io, 90, `${secondsInWords(f.durationMs)} · ${f.file}`)}`);
  }
  for (const p of result.problems) io.out(`  ${paint(io, 31, `! ${'invalid'.padEnd(10)}`)} ${p.file}  ${paint(io, 90, p.message)}`);
  for (const f of result.notRun) io.out(`  ${paint(io, 90, `- ${'not run'.padEnd(10)}`)} ${f}`);
  const by = (s: RunStatus): number => result.flows.filter((f) => f.status === s).length;
  const extra = [
    result.problems.length ? `${result.problems.length} invalid` : '',
    result.notRun.length ? `${result.notRun.length} not run` : '',
  ].filter(Boolean);
  io.out(
    `\n${paint(io, colourOf(result.status), `Suite ${result.status}`)}: ${by('passed')} of ${result.flows.length} flow(s) passed, ${by('failed')} failed, ${by('incomplete')} incomplete${extra.length ? `, ${extra.join(', ')}` : ''} in ${secondsInWords(result.durationMs)}`,
  );
}
