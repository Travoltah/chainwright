/** Loading flow files with their datasets, shared by validate, list and run. */
import { readFile } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import {
  describeMissingDataKey,
  findMissingDataKeys,
  parseFlow,
  referencedDataKeys,
  type DataRow,
  type Flow,
  type Issue,
  type PathSegment,
} from '@chainwright/flow-schema';
import { loadDataset, type Io } from './shared.js';

export interface LoadedFlow {
  file: string;
  /** Path relative to the current folder, for messages. */
  rel: string;
  /** Present when the file has no errors. */
  flow: Flow | undefined;
  issues: Issue[];
  /** Rows from the flow's data: (file or inline), when it has a dataset that loaded. */
  rows?: DataRow[];
  lineOf(at: readonly PathSegment[]): number | undefined;
}

/**
 * Reads and validates a flow file. When the flow names a dataset file, the file is loaded:
 * a missing or unreadable dataset is an error, rows lacking columns the steps read are warnings.
 */
export async function loadFlowFile(file: string, io: Io): Promise<LoadedFlow> {
  const rel = relative(io.cwd, file) || file;
  const parsed = parseFlow(await readFile(file, 'utf8'));
  const issues = [...parsed.issues];
  let rows: DataRow[] | undefined;
  let flow = parsed.flow;

  if (flow && typeof flow.data === 'string') {
    const line = parsed.lineOf(['data']);
    try {
      rows = await loadDataset(flow.data, dirname(file));
      for (const m of findMissingDataKeys(rows, referencedDataKeys(flow))) {
        issues.push({ level: 'warning', path: 'data', message: describeMissingDataKey(m), line });
      }
    } catch (e) {
      issues.push({ level: 'error', path: 'data', message: (e as Error).message, line });
      flow = undefined;
      rows = undefined;
    }
  } else if (flow && Array.isArray(flow.data)) {
    rows = flow.data;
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
