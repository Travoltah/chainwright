/**
 * The visual builder (build plan slice 4.6): a flow as a diagram, two-way with its YAML. The YAML text is the single
 * source of truth: the diagram is drawn from it, and every change made in the diagram is written back into the text
 * with the plain-English editor's `applyDraft`, so comments and untouched steps keep their exact form (ADR 0028).
 */
import { parseFlow } from '@chainwright/flow-schema';
import { isMap, isSeq, LineCounter, parseDocument } from 'yaml';
import { applyDraft, PHASES, readDraft, stepIdFor, type EditorDraft, type EditorStep, type Phase } from './editor.ts';

export interface BuilderIssue {
  level: 'error' | 'warning';
  message: string;
  line: number | null;
  /** The step the issue is about (its index in `Diagram.steps`), when it is about one. */
  step: number | null;
}

export interface DiagramStep {
  /** The node id: the step id, or a stand-in when two steps share an id. */
  node: string;
  phase: Phase;
  /** Position inside its phase. */
  index: number;
  id: string;
  channel: string;
  /** What the step does, in plain English: its intent, else its name, else its id. */
  title: string;
  /** Whether the step has its technical part (written by the Author or by hand). */
  written: boolean;
  /** Short lines describing the technical part, such as "GET ${env.api}/balance". */
  summary: string[];
  checks: number;
  saves: string[];
  runAlways: boolean;
  errors: number;
  warnings: number;
}

export interface Diagram {
  /** Null when the text cannot be read as a flow at all (then the diagram keeps its last good state). */
  draft: EditorDraft | null;
  steps: DiagramStep[];
  issues: BuilderIssue[];
  /** Why the diagram cannot be drawn, when `draft` is null. */
  unreadable: string | null;
}

type Raw = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const short = (s: string, n = 64): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const isRaw = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One or two lines saying what a step's technical part does, by channel. */
export function summarise(step: Raw): string[] {
  const out: string[] = [];
  switch (str(step['channel'])) {
    case 'api': {
      const r = isRaw(step['request']) ? step['request'] : null;
      if (r) out.push(short(`${str(r['method']) || 'GET'} ${str(r['url'])}`));
      break;
    }
    case 'db':
      if (step['query']) out.push(short(str(step['query'])));
      break;
    case 'ussd':
      if (step['session']) {
        const inputs = Array.isArray(step['inputs']) ? (step['inputs'] as unknown[]).map(str) : [];
        out.push(short(`Dial ${str(step['session'])}${inputs.length > 0 ? `, then ${inputs.join(', ')}` : ''}`));
      }
      break;
    case 'sms': {
      const w = isRaw(step['waitFor']) ? step['waitFor'] : null;
      if (w) out.push(short(`Wait for an SMS to ${str(w['to'])}${w['contains'] ? ` with "${str(w['contains'])}"` : ''}`));
      break;
    }
    case 'web':
    case 'mobile': {
      const actions = Array.isArray(step['actions']) ? (step['actions'] as unknown[]) : [];
      if (actions.length > 0) {
        const first = isRaw(actions[0]) ? Object.keys(actions[0])[0] ?? '' : '';
        out.push(`${actions.length === 1 ? '1 action' : `${actions.length} actions`}${first ? `, starting with ${first}` : ''}`);
      }
      break;
    }
    default:
      break;
  }
  return out;
}

/** The text as a diagram: its steps with their summaries and issues. Never throws. */
export function readDiagram(source: string): Diagram {
  const doc = parseDocument(source);
  if (doc.errors.length > 0 || !isMap(doc.contents)) {
    const parsed = parseFlow(source);
    const first = parsed.issues[0];
    return {
      draft: null,
      steps: [],
      issues: parsed.issues.map((i) => ({ level: i.level, message: i.message, line: i.line ?? null, step: null })),
      unreadable: first ? `${first.line ? `Line ${first.line}: ` : ''}${first.message}` : 'The text is not a flow (key: value pairs).',
    };
  }
  const draft = readDraft(source);
  const js = (doc.toJS() ?? {}) as Raw;
  const counts = new Map<string, number>();
  for (const s of draft.steps) counts.set(s.id, (counts.get(s.id) ?? 0) + 1);
  const byPhase: Record<Phase, number> = { setup: 0, steps: 0, teardown: 0 };
  const steps: DiagramStep[] = draft.steps.map((s) => {
    const index = byPhase[s.phase]++;
    const list = Array.isArray(js[s.phase]) ? (js[s.phase] as unknown[]) : [];
    const raw = isRaw(list[index]) ? (list[index] as Raw) : {};
    const unique = s.id && counts.get(s.id) === 1;
    return {
      node: unique ? s.id : `${s.phase}#${index}`,
      phase: s.phase,
      index,
      id: s.id,
      channel: s.channel,
      title: s.sentence || s.id || 'Unnamed step',
      written: s.written,
      summary: summarise(raw),
      checks: isRaw(raw['assert']) ? Object.keys(raw['assert']).length : 0,
      saves: isRaw(raw['extract']) ? Object.keys(raw['extract']) : [],
      runAlways: raw['runAlways'] === true,
      errors: 0,
      warnings: 0,
    };
  });
  const issues: BuilderIssue[] = parseFlow(source).issues.map((i) => {
    const m = /^(setup|steps|teardown)\[(\d+)\]/.exec(i.path);
    const at = m ? steps.findIndex((s) => s.phase === m[1] && s.index === Number(m[2])) : -1;
    const step = at >= 0 ? steps[at] : undefined;
    if (step) {
      if (i.level === 'error') step.errors++;
      else step.warnings++;
    }
    return { level: i.level, message: i.message, line: i.line ?? null, step: at >= 0 ? at : null };
  });
  return { draft, steps, issues, unreadable: null };
}

// ---------- layout ----------

export const LANE_X: Record<Phase, number> = { setup: 0, steps: 290, teardown: 580 };
export const NODE_WIDTH = 260;
export const ROW = 132;
export const TOP = 56;

export const LANE_TITLE: Record<Phase, string> = { setup: 'Before the test', steps: 'Steps', teardown: 'Afterwards (always runs)' };

export interface Placed {
  node: string;
  x: number;
  y: number;
}

/** Where each step sits: one column per phase, in order from the top. */
export function layout(steps: DiagramStep[]): Placed[] {
  return steps.map((s) => ({ node: s.node, x: LANE_X[s.phase], y: TOP + s.index * ROW }));
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  /** The hand-over from the steps to the clean-up, which runs even after a failure. */
  always: boolean;
}

/** The order the steps run in: down each column, from before the test to the steps to afterwards. */
export function edges(steps: DiagramStep[]): Edge[] {
  const out: Edge[] = [];
  let prev: DiagramStep | undefined;
  for (const phase of PHASES) {
    for (const s of steps.filter((x) => x.phase === phase)) {
      if (prev) out.push({ id: `${prev.node}->${s.node}`, from: prev.node, to: s.node, always: s.phase === 'teardown' && prev.phase !== 'teardown' });
      prev = s;
    }
  }
  return out;
}

// ---------- edits made in the diagram ----------

/** The phase whose column is nearest to `x`. */
export function phaseAt(x: number): Phase {
  let best: Phase = 'steps';
  for (const p of PHASES) if (Math.abs(x - LANE_X[p]) < Math.abs(x - LANE_X[best])) best = p;
  return best;
}

/** The draft with the step dropped at (x, y): into the nearest column, before the first step below it. */
export function moveTo(draft: EditorDraft, steps: DiagramStep[], node: string, x: number, y: number): EditorDraft {
  const at = steps.findIndex((s) => s.node === node);
  const moved = draft.steps[at];
  if (!moved) return draft;
  const phase = phaseAt(x);
  const rest = draft.steps.filter((_, i) => i !== at);
  const restDiagram = steps.filter((_, i) => i !== at);
  // How many steps of the target column sit above the drop point (using their drawn positions).
  const above = restDiagram.filter((s) => s.phase === phase && TOP + s.index * ROW + ROW / 2 < y + ROW / 2).length;
  const target = rest.filter((s) => s.phase === phase);
  const before = target[above];
  const step = { ...moved, phase };
  let insertAt: number;
  if (before) insertAt = rest.indexOf(before);
  else {
    // After the column's last step, or where the phase starts when the column is empty.
    const last = target[target.length - 1];
    insertAt = last ? rest.indexOf(last) + 1 : rest.filter((s) => PHASES.indexOf(s.phase) <= PHASES.indexOf(phase)).length;
  }
  return { ...draft, steps: [...rest.slice(0, insertAt), step, ...rest.slice(insertAt)] };
}

/** The draft with a step one place up (-1) or down (1) in its section; unchanged at either end. */
export function shiftStep(draft: EditorDraft, steps: DiagramStep[], node: string, by: -1 | 1): EditorDraft {
  const at = steps.findIndex((s) => s.node === node);
  const step = draft.steps[at];
  const other = draft.steps[at + by];
  if (!step || !other || other.phase !== step.phase) return draft;
  const next = [...draft.steps];
  next[at] = other;
  next[at + by] = step;
  return { ...draft, steps: next };
}

/** The draft with a step moved to the end of another section. */
export function toPhase(draft: EditorDraft, steps: DiagramStep[], node: string, phase: Phase): EditorDraft {
  return moveTo(draft, steps, node, LANE_X[phase], Number.MAX_SAFE_INTEGER / 2);
}

/** The draft with a new plain-English step at the end of a phase (or after `after`). Returns the new step's id. */
export function addStep(draft: EditorDraft, phase: Phase, sentence: string, channel = 'api', after?: string): { draft: EditorDraft; id: string } {
  const id = stepIdFor(sentence, draft.steps.map((s) => s.id));
  const step: EditorStep = { key: `new-${id}`, phase, origId: null, id, channel, sentence, sentenceIsName: false, written: false };
  const afterAt = after ? draft.steps.findIndex((s) => s.id === after && s.phase === phase) : -1;
  let at = afterAt >= 0 ? afterAt + 1 : -1;
  if (at < 0) {
    const inPhase = draft.steps.map((s, i) => [s, i] as const).filter(([s]) => s.phase === phase);
    const last = inPhase[inPhase.length - 1];
    at = last ? last[1] + 1 : draft.steps.filter((s) => PHASES.indexOf(s.phase) < PHASES.indexOf(phase)).length;
  }
  return { draft: { ...draft, steps: [...draft.steps.slice(0, at), step, ...draft.steps.slice(at)] }, id };
}

/** Applies a diagram edit to the text. */
export function edit(source: string, change: (draft: EditorDraft, steps: DiagramStep[]) => EditorDraft): string {
  const d = readDiagram(source);
  if (!d.draft) return source;
  return applyDraft(source, change(d.draft, d.steps)).source;
}

// ---------- between the diagram and the text ----------

export interface StepRange {
  node: string;
  /** Offsets of the step in the text, for selecting it. */
  start: number;
  end: number;
  line: number;
}

/** Where each step is in the text, in the order of `Diagram.steps`. */
export function stepRanges(source: string, steps: DiagramStep[]): StepRange[] {
  const lines = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lines });
  const out: StepRange[] = [];
  for (const s of steps) {
    const seq = doc.get(s.phase, true);
    const item = isSeq(seq) ? (seq.items[s.index] as { range?: [number, number, number] } | undefined) : undefined;
    if (item?.range) out.push({ node: s.node, start: item.range[0], end: item.range[1], line: lines.linePos(item.range[0]).line });
  }
  return out;
}

/** The step the text cursor is in, if any. */
export function stepAtOffset(ranges: StepRange[], offset: number): string | null {
  // A step's range starts at its first key, after the "- ": count the dash's line as part of it.
  const hit = ranges.find((r) => offset >= r.start - 4 && offset <= r.end);
  return hit?.node ?? null;
}
