/**
 * Turns flow file text into a typed Flow plus a list of issues with line numbers.
 */
import { LineCounter, parseDocument } from 'yaml';
import type { PathSegment } from './expression.js';
import { FlowSchema, type Flow } from './schema.js';
import { formatPath, validateFlow, type Issue } from './validate.js';

export interface ParseResult {
  /** Present when the file is valid enough to run (no errors). Warnings may still exist. */
  flow: Flow | undefined;
  issues: Issue[];
  /** Line (1-based) of a location in the source, e.g. lineOf(['data']). Undefined when unknown. */
  lineOf(at: readonly PathSegment[]): number | undefined;
}

export function parseFlow(source: string): ParseResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { lineCounter, prettyErrors: false });
  const issues: Issue[] = [];

  const seenLines = new Set<number>();
  for (const err of doc.errors) {
    const line = lineCounter.linePos(err.pos[0]).line;
    let message = `YAML: ${err.message.split('\n')[0] ?? err.message}`;
    // The most common mistake: an unquoted path such as rows[0].balance inside an inline { } map.
    if (/flow (map|seq|collection)/i.test(message) && !seenLines.has(line)) {
      message +=
        '. Inside inline { } maps, quote keys and values that contain [ ] { } or commas, e.g. "rows[0].balance", or write the map on separate lines';
    }
    seenLines.add(line);
    issues.push({ level: 'error', path: '', message, line });
  }
  if (issues.length > 0) return { flow: undefined, issues, lineOf: () => undefined };

  const lineOf = (at: readonly PathSegment[]): number | undefined => {
    for (let n = at.length; n >= 0; n--) {
      const node = doc.getIn(at.slice(0, n), true) as { range?: [number, number, number] } | null | undefined;
      if (node && typeof node === 'object' && Array.isArray(node.range)) {
        return lineCounter.linePos(node.range[0]).line;
      }
    }
    return undefined;
  };

  const raw: unknown = doc.toJS();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { flow: undefined, issues: [{ level: 'error', path: '', message: 'A flow file must be a YAML mapping (key: value pairs)', line: 1 }], lineOf };
  }

  const parsed = FlowSchema.safeParse(raw);
  if (!parsed.success) {
    for (const zi of parsed.error.issues) {
      const at = zi.path.filter((k): k is string | number => typeof k !== 'symbol');
      issues.push({ level: 'error', path: formatPath(at), message: zi.message, line: lineOf(at), at });
    }
    return { flow: undefined, issues: sortIssues(issues), lineOf };
  }

  for (const vi of validateFlow(parsed.data)) {
    issues.push({ ...vi, line: vi.line ?? (vi.at ? lineOf(vi.at) : undefined) });
  }
  const hasErrors = issues.some((i) => i.level === 'error');
  return { flow: hasErrors ? undefined : parsed.data, issues: sortIssues(issues), lineOf };
}

function sortIssues(list: Issue[]): Issue[] {
  return [...list].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}
