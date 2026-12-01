/**
 * The tests list and flow view (build plan slice 4.3): grouping flows by folder or tag, filtering, and putting
 * validation issues next to the YAML line they are about.
 */

export interface Issue {
  level: 'error' | 'warning';
  path: string;
  message: string;
  line: number | null;
}

export interface ValidFlow {
  file: string;
  id: string;
  name: string;
  tags: string[];
  channels: string[];
  steps: number;
  rows: number | null;
  issues: Issue[];
}

export interface BrokenFlow {
  file: string;
  invalid: string;
  issues: Issue[];
}

export type FlowListing = ValidFlow | BrokenFlow;

export const isBroken = (f: FlowListing): f is BrokenFlow => 'invalid' in f;

/** The folder a flow file is in, inside the project folder; '' for the top level. */
export function folderOf(file: string): string {
  const i = file.lastIndexOf('/');
  return i < 0 ? '' : file.slice(0, i);
}

/** The file name without its folder and the .flow.yaml ending. */
export function baseName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1).replace(/\.flow\.ya?ml$/i, '');
}

export const titleOf = (f: FlowListing): string => (isBroken(f) ? baseName(f.file) : f.name);

export interface Group {
  /** The folder or tag; '' is the top folder, or flows without tags. */
  key: string;
  flows: FlowListing[];
}

const byTitle = (a: FlowListing, b: FlowListing): number => titleOf(a).localeCompare(titleOf(b));

/** Flows grouped by folder, the top folder first, then folders in order. */
export function groupByFolder(flows: FlowListing[]): Group[] {
  const groups = new Map<string, FlowListing[]>();
  for (const f of flows) groups.set(folderOf(f.file), [...(groups.get(folderOf(f.file)) ?? []), f]);
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
    .map(([key, list]) => ({ key, flows: list.sort(byTitle) }));
}

/**
 * Flows grouped by tag; a flow with two tags is in both groups. Flows without tags (and broken ones) come last.
 * With `only`, just that tag's group.
 */
export function groupByTag(flows: FlowListing[], only?: string): Group[] {
  const groups = new Map<string, FlowListing[]>();
  for (const f of flows) {
    const tags = isBroken(f) || f.tags.length === 0 ? [''] : f.tags;
    for (const t of tags) groups.set(t, [...(groups.get(t) ?? []), f]);
  }
  return [...groups.entries()]
    .filter(([key]) => only === undefined || key === only)
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([key, list]) => ({ key, flows: list.sort(byTitle) }));
}

/** Every tag with how many flows have it, most used first. */
export function tagCounts(flows: FlowListing[]): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const f of flows) if (!isBroken(f)) for (const t of f.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Flows with the tag (when given) whose name, id, file or tags contain the search words (all of them). */
export function filterFlows(flows: FlowListing[], options: { tag?: string | undefined; q?: string | undefined }): FlowListing[] {
  const words = (options.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return flows.filter((f) => {
    if (options.tag && (isBroken(f) || !f.tags.includes(options.tag))) return false;
    // A broken flow is found by its file only: its error message mentions unrelated examples.
    const haystack = (isBroken(f) ? [f.file] : [f.file, f.id, f.name, ...f.tags]).join(' ').toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

export function issueCounts(issues: Issue[]): { errors: number; warnings: number } {
  return { errors: issues.filter((i) => i.level === 'error').length, warnings: issues.filter((i) => i.level === 'warning').length };
}

/** "Ready", "2 warnings" or "Broken: 3 errors", for the status column. */
export function statusOf(f: FlowListing): { label: string; tone: 'good' | 'warn' | 'bad' } {
  const { errors, warnings } = issueCounts(f.issues);
  if (isBroken(f) || errors > 0) return { label: `Broken: ${errors || 1} ${errors === 1 || errors === 0 ? 'error' : 'errors'}`, tone: 'bad' };
  if (warnings > 0) return { label: `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`, tone: 'warn' };
  return { label: 'Ready', tone: 'good' };
}

export interface SourceLine {
  n: number;
  text: string;
  issues: Issue[];
}

/** The file's lines with each issue attached to its line; issues without a usable line are returned separately. */
export function annotate(content: string, issues: Issue[]): { lines: SourceLine[]; unplaced: Issue[] } {
  const lines: SourceLine[] = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map((text, i) => ({ n: i + 1, text, issues: [] }));
  const unplaced: Issue[] = [];
  for (const issue of issues) {
    const line = issue.line !== null ? lines[issue.line - 1] : undefined;
    if (line) line.issues.push(issue);
    else unplaced.push(issue);
  }
  return { lines, unplaced };
}

export interface Token {
  text: string;
  kind: 'key' | 'comment' | 'dash' | 'plain';
}

/** Light YAML colouring for one line: keys, list dashes and comments. Values stay plain text. */
export function yamlTokens(line: string): Token[] {
  const out: Token[] = [];
  const m = /^(\s*)(- )?(?:((?:"[^"]*"|'[^']*'|[^\s#'"{[\]}][^:#]*?)):(?=\s|$))?(.*)$/.exec(line);
  if (!m) return [{ text: line, kind: 'plain' }];
  const [, indent = '', dash, key, rest = ''] = m;
  if (indent) out.push({ text: indent, kind: 'plain' });
  if (dash) out.push({ text: dash, kind: 'dash' });
  if (key !== undefined) out.push({ text: key, kind: 'key' }, { text: ':', kind: 'plain' });
  // A comment starts at a # that begins the line or follows a space, outside quotes.
  let inQuote: string | null = null;
  let cut = -1;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (inQuote) {
      if (c === inQuote) inQuote = null;
    } else if (c === '"' || c === "'") {
      inQuote = c;
    } else if (c === '#' && (i === 0 ? key === undefined : /\s/.test(rest[i - 1] ?? ''))) {
      cut = i;
      break;
    }
  }
  const value = cut >= 0 ? rest.slice(0, cut) : rest;
  if (value) out.push({ text: value, kind: 'plain' });
  if (cut >= 0) out.push({ text: rest.slice(cut), kind: 'comment' });
  return out;
}

/** Display names and colours of channels, as in the prototype. */
export const CHANNELS: Record<string, string> = { web: 'Web', api: 'API', db: 'DB', ussd: 'USSD', sms: 'SMS', mobile: 'Mobile', perf: 'Perf' };
export const channelName = (c: string): string => CHANNELS[c] ?? c;

/** The studio address of a flow: /projects/<p>/tests/<folder>/<file>. Each part is encoded. */
export function flowHref(project: string, file: string): string {
  return `/projects/${encodeURIComponent(project)}/tests/${file.split('/').map(encodeURIComponent).join('/')}`;
}
