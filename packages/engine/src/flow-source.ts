/**
 * Finding and loading flow files from a folder, shared by the CLI (validate, list, run) and the control-plane
 * API (project flow listings, runs). Behaviour is documented in docs/architecture/engine.md.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DatasetError,
  describeMissingDataKey,
  findDataSecretProblems,
  findMissingDataKeys,
  findPoolKeyProblems,
  isDataPool,
  isDataSetRef,
  parseDatasetText,
  parseFlow,
  referencedDataKeys,
  splitDataRef,
  type DataRow,
  type Flow,
  type Issue,
  type PathSegment,
} from '@chainwright/flow-schema';

/** A path that does not exist or is not allowed. The message is meant for people. */
export class FlowSourceError extends Error {
  override readonly name = 'FlowSourceError';
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

/** Expands files and folders into *.flow.yaml / *.flow.yml files, sorted. Paths are relative to `cwd`. */
export async function findFlowFiles(paths: string[], cwd: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(full);
      } else if (/\.flow\.ya?ml$/i.test(entry.name)) {
        found.push(full);
      }
    }
  };
  for (const p of paths) {
    const abs = resolve(cwd, p);
    const info = await stat(abs).catch(() => undefined);
    if (!info) throw new FlowSourceError(`Path not found: ${p}`);
    if (info.isDirectory()) await walk(abs);
    else found.push(abs);
  }
  return [...new Set(found)].sort();
}

/** True when `path` is `root` or inside it, after following symbolic links. */
export async function isInside(root: string, path: string): Promise<boolean> {
  const real = async (p: string): Promise<string> => realpath(p).catch(() => resolve(p));
  const rel = relative(await real(root), await real(path));
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

/** Loads "datasets/subscribers.csv" or "datasets/subscribers.yaml#active_wallet" relative to baseDir. */
export async function loadDataset(ref: string, baseDir: string, options: { root?: string } = {}): Promise<DataRow[]> {
  const { file, selector } = splitDataRef(ref);
  const path = resolve(baseDir, file);
  if (options.root !== undefined && !(await isInside(options.root, path))) {
    throw new DatasetError(`Dataset file ${file} is outside the flows folder. Keep datasets next to the flows that use them.`);
  }
  const text = await readFile(path, 'utf8').catch(() => {
    throw new DatasetError(`Dataset file not found: ${file} (looked in ${baseDir})`);
  });
  return parseDatasetText(text, file, selector);
}

const DATA_SET_EXTENSIONS = ['.csv', '.yaml', '.yml', '.json'];

/**
 * Loads the data set `name` from a folder (ADR 0047): `<name>.csv`, `.yaml`, `.yml` or `.json`, a single list of
 * rows. Undefined when no such file exists; an error when there are two, or the file is not a valid list of rows.
 */
export async function loadDataSetFile(name: string, folder: string): Promise<DataRow[] | undefined> {
  const found: string[] = [];
  for (const ext of DATA_SET_EXTENSIONS) {
    const info = await stat(join(folder, name + ext)).catch(() => undefined);
    if (info?.isFile()) found.push(name + ext);
  }
  const [file, other] = found;
  if (file === undefined) return undefined;
  if (other !== undefined) throw new DatasetError(`Data set "${name}" is in both ${found.join(' and ')}; keep one of them`);
  const text = await readFile(join(folder, file), 'utf8');
  return parseDatasetText(text, file);
}

export interface LoadOptions {
  /** Refuse dataset files outside this folder. */
  root?: string;
  /**
   * The folder of data set files for `data: { set }` (cw run's --data-sets). Without it, data sets are left for
   * the caller (the API reads them from the project).
   */
  dataSets?: string;
  /** The --data-sets value as the person wrote it, for messages. */
  dataSetsLabel?: string;
}

export interface LoadedFlow {
  file: string;
  /** Path relative to the folder the caller works from, for messages and listings. */
  rel: string;
  /** Present when the file has no errors. */
  flow: Flow | undefined;
  issues: Issue[];
  /**
   * Rows from the flow's data: (file, inline or data set file), when it has a dataset that loaded. For a pool, every
   * row of the pool; the flow runs `take` times, on rows it leases.
   */
  rows?: DataRow[];
  lineOf(at: readonly PathSegment[]): number | undefined;
}

/**
 * Reads and validates a flow file. When the flow names a dataset file, the file is loaded:
 * a missing or unreadable dataset is an error, rows lacking columns the steps read are warnings.
 * With `root`, datasets outside that folder are refused.
 */
export async function loadFlowFile(file: string, cwd: string, options: LoadOptions = {}): Promise<LoadedFlow> {
  return loadFlowText(await readFile(file, 'utf8'), file, cwd, options);
}

/**
 * Validates a flow's text as if it were the file `file` (for example a version that is not on disk, such as a
 * person's open pull request); datasets are read relative to that file, as {@link loadFlowFile} does.
 */
export async function loadFlowText(text: string, file: string, cwd: string, options: LoadOptions = {}): Promise<LoadedFlow> {
  const rel = (relative(cwd, file) || file).split(sep).join('/');
  const parsed = parseFlow(text);
  const issues = [...parsed.issues];
  let rows: DataRow[] | undefined;
  let flow = parsed.flow;

  if (flow && typeof flow.data === 'string') {
    const line = parsed.lineOf(['data']);
    try {
      rows = await loadDataset(flow.data, dirname(file), options);
      for (const m of findMissingDataKeys(rows, referencedDataKeys(flow))) {
        issues.push({ level: 'warning', path: 'data', message: describeMissingDataKey(m), line });
      }
      const problems = findDataSecretProblems(rows, flow.data);
      for (const p of problems) issues.push({ level: 'error', path: 'data', message: p.message, line });
      if (problems.length > 0) {
        flow = undefined;
        rows = undefined;
      }
    } catch (e) {
      issues.push({ level: 'error', path: 'data', message: (e as Error).message, line });
      flow = undefined;
      rows = undefined;
    }
  } else if (flow && Array.isArray(flow.data)) {
    rows = flow.data;
  } else if (flow && (isDataSetRef(flow.data) || isDataPool(flow.data)) && options.dataSets !== undefined) {
    // A pool is a data set whose rows are leased (ADR 0047), so it is read from the same folder.
    const pool = isDataPool(flow.data) ? flow.data : undefined;
    const field = pool ? 'pool' : 'set';
    const line = parsed.lineOf(['data', field]);
    const name = pool ? pool.pool : isDataSetRef(flow.data) ? flow.data.set : '';
    const where = options.dataSetsLabel ?? options.dataSets;
    try {
      rows = await loadDataSetFile(name, options.dataSets);
      if (rows === undefined) {
        issues.push({
          level: 'warning',
          path: `data.${field}`,
          message: `${pool ? 'Pool' : 'Data set'} "${name}" is not in ${where}: add ${name}.csv, .yaml, .yml or .json there, or point --data-sets at the folder that has it`,
          line,
        });
      } else {
        for (const m of findMissingDataKeys(rows, referencedDataKeys(flow))) {
          issues.push({ level: 'warning', path: 'data', message: describeMissingDataKey(m), line });
        }
        for (const p of findDataSecretProblems(rows, `${pool ? 'Pool' : 'Data set'} ${name}`)) issues.push({ level: 'error', path: 'data', message: p.message, line });
        if (pool) {
          for (const message of findPoolKeyProblems(rows, name)) issues.push({ level: 'error', path: 'data.pool', message, line });
          if (pool.take > rows.length) {
            issues.push({
              level: 'warning',
              path: 'data.take',
              message: `take is ${pool.take} but the pool "${name}" has ${rows.length} row(s), so some runs of this flow wait for others to release a row`,
              line: parsed.lineOf(['data', 'take']) ?? line,
            });
          }
        }
      }
    } catch (e) {
      issues.push({ level: 'error', path: 'data', message: (e as Error).message, line });
    }
    if (issues.some((i) => i.level === 'error')) {
      flow = undefined;
      rows = undefined;
    }
  }
  return { file, rel, flow, issues, rows, lineOf: parsed.lineOf };
}

/** Short reason a file cannot run, e.g. "2 error(s); first: line 4: steps[0]: ...". */
export function summariseErrors(loaded: LoadedFlow): string {
  const errors = loaded.issues.filter((i) => i.level === 'error');
  const first = errors[0];
  if (!first) return 'has errors';
  const where = [first.line ? `line ${first.line}` : '', first.path].filter(Boolean).join(': ');
  return `${errors.length} error(s); first: ${where ? `${where}: ` : ''}${first.message}`;
}

/** Channels a flow uses, in order of first use. */
export function channelsOf(flow: Flow): string[] {
  return [...new Set([...flow.setup, ...flow.steps, ...flow.teardown].map((s) => s.channel))];
}

/** One validation problem in a flow listing. */
export interface ListedIssue {
  level: Issue['level'];
  path: string;
  message: string;
  line: number | null;
}

/** One entry of `cw list --json` and of `GET /v1/projects/:projectId/flows`. */
export type FlowListing =
  | {
      file: string;
      id: string;
      name: string;
      tags: string[];
      channels: string[];
      steps: number;
      rows: number | null;
      issues: ListedIssue[];
    }
  | { file: string; invalid: string; issues: ListedIssue[] };

/** The listing entry for a loaded flow file; the CLI and the API print exactly this. */
export function listingOf(loaded: LoadedFlow): FlowListing {
  const issues = loaded.issues.map((i) => ({ level: i.level, path: i.path, message: i.message, line: i.line ?? null }));
  const f = loaded.flow;
  if (!f) return { file: loaded.rel, invalid: summariseErrors(loaded), issues };
  return {
    file: loaded.rel,
    id: f.id,
    name: f.flow,
    tags: f.tags,
    channels: channelsOf(f),
    steps: f.setup.length + f.steps.length + f.teardown.length,
    // How many times the flow runs: once per row, or `take` times for a pool.
    rows: isDataPool(f.data) ? f.data.take : (loaded.rows?.length ?? null),
    issues,
  };
}
