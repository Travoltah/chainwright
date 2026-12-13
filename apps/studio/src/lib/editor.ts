/**
 * The plain-English editor (build plan slice 4.5): a flow as sentences, one per step, and back. Edits are applied to
 * the YAML document itself, so comments and steps that were not touched stay exactly as they were (ADR 0027).
 */
import { isMap, isSeq, parseDocument, type Document, type YAMLMap, type YAMLSeq } from 'yaml';

export const CHANNELS = ['api', 'web', 'db', 'ussd', 'sms', 'mobile'] as const;
export type Phase = 'setup' | 'steps' | 'teardown';
export const PHASES: Phase[] = ['setup', 'steps', 'teardown'];

export interface EditorStep {
  /** Stable key for the page while editing; new steps get one too. */
  key: string;
  phase: Phase;
  /** The id in the file when the editor opened it; null for a new step. */
  origId: string | null;
  id: string;
  channel: string;
  /** What the step should do, in plain English: its intent, or its name when it has no intent. */
  sentence: string;
  /** Whether the sentence is the step's `name` (a label on a hand-written step) rather than its intent. */
  sentenceIsName: boolean;
  /** Whether the step has channel details (written by the Author or by hand). */
  written: boolean;
}

export interface EditorDraft {
  name: string;
  id: string;
  description: string;
  tags: string[];
  steps: EditorStep[];
}

/** Fields that are not channel details. */
const OWN_FIELDS = new Set(['id', 'channel', 'name', 'intent', 'timeout', 'retry', 'runAlways']);
const AUTHOR_COMMENT = /^ (Compiled from the intent by Chainwright Author|Review it before relying on it)/;

let counter = 0;
export const newKey = (): string => `new-${Date.now().toString(36)}-${(counter++).toString(36)}`;

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

/** The flow as the editor shows it. Throws when the text is not a YAML map, which the flow view reports first. */
export function readDraft(source: string): EditorDraft {
  const doc = parseDocument(source);
  const js = (doc.toJS() ?? {}) as Record<string, unknown>;
  const steps: EditorStep[] = [];
  for (const phase of PHASES) {
    const list = Array.isArray(js[phase]) ? (js[phase] as Record<string, unknown>[]) : [];
    list.forEach((s, i) => {
      const intent = text(s['intent']);
      const name = text(s['name']);
      steps.push({
        key: `${phase}-${i}-${text(s['id'])}`,
        phase,
        origId: text(s['id']),
        id: text(s['id']),
        channel: text(s['channel']) || 'api',
        sentence: intent || name,
        sentenceIsName: !intent && Boolean(name),
        written: Object.keys(s).some((k) => !OWN_FIELDS.has(k)),
      });
    });
  }
  const tags = Array.isArray(js['tags']) ? (js['tags'] as unknown[]).map(text).filter(Boolean) : [];
  return { name: text(js['flow']), id: text(js['id']), description: text(js['description']), tags, steps };
}

/** A step id from its sentence: "Dial *123# and withdraw 500" -> "dial_123_and_withdraw". Unique among `taken`. */
export function stepIdFor(sentence: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const words = sentence
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  let base = '';
  for (const w of words) {
    if ((base ? `${base}_${w}` : w).length > 28) break;
    base = base ? `${base}_${w}` : w;
  }
  if (!/^[a-z]/.test(base)) base = `step${base ? `_${base}` : ''}`;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
  return id;
}

/** A flow id from its name: "Agent cash-out, end to end" -> "agent-cash-out-end-to-end", optionally under a prefix. */
export function flowIdFor(name: string, prefix = ''): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  const id = slug || 'new-test';
  return prefix ? `${prefix}.${id}` : id;
}

/** Where a new flow is saved: "<folder>/<name as words>.flow.yaml". */
export function fileFor(folder: string, name: string): string {
  const base = flowIdFor(name);
  return `${folder ? `${folder.replace(/\/+$/, '')}/` : ''}${base}.flow.yaml`;
}

export interface Applied {
  source: string;
  /** Steps the Author should write: new ones, and ones whose intent or channel changed. */
  toWrite: string[];
}

function phaseSeq(doc: Document, phase: Phase): YAMLSeq | undefined {
  const node = doc.get(phase, true);
  return isSeq(node) ? node : undefined;
}

function stripDetails(map: YAMLMap): void {
  for (const pair of [...map.items]) {
    const key = text((pair.key as { value?: unknown })?.value ?? pair.key);
    if (!OWN_FIELDS.has(key)) map.delete(key);
  }
  if (map.commentBefore) {
    const kept = map.commentBefore.split('\n').filter((l) => l.trim() && !AUTHOR_COMMENT.test(l));
    map.commentBefore = kept.length > 0 ? kept.join('\n') : undefined;
  }
}

/** New top-level fields go after the flow's name and id (where people look for them), not at the end. */
function placeAfterId(map: YAMLMap, keys: string[]): void {
  const keyOf = (i: number): string => text((map.items[i]?.key as { value?: unknown })?.value ?? map.items[i]?.key);
  for (const key of [...keys].reverse()) {
    const at = map.items.findIndex((_, i) => keyOf(i) === key);
    const anchor = map.items.findIndex((_, i) => keyOf(i) === 'id');
    const firstStep = map.items.findIndex((_, i) => ['context', 'data', 'setup', 'steps', 'teardown'].includes(keyOf(i)));
    // Only a field that ended up after the steps is moved; one already in place stays where it is.
    if (at < 0 || anchor < 0 || firstStep < 0 || at < firstStep) continue;
    const [pair] = map.items.splice(at, 1);
    if (pair) map.items.splice(anchor + 1, 0, pair);
  }
}

/**
 * Writes the draft into the flow text. Steps keep their YAML (and comments) unless their intent or channel changed,
 * in which case their channel details are removed so the Author writes them again.
 */
export function applyDraft(source: string, draft: EditorDraft): Applied {
  const doc = parseDocument(source);
  if (!isMap(doc.contents)) {
    throw new Error('The flow file is not a YAML map; open it as text to fix it.');
  }
  const before = readDraft(source);
  // Only what changed is set, so untouched lines keep their exact form.
  const changedKeys = new Set<string>();
  if (before.name !== draft.name.trim()) changedKeys.add('flow');
  if (before.id !== draft.id.trim()) changedKeys.add('id');
  if (before.description !== draft.description.trim()) changedKeys.add('description');
  if (before.tags.join('\n') !== draft.tags.join('\n')) changedKeys.add('tags');
  if (before.name !== draft.name.trim()) doc.set('flow', draft.name.trim());
  if (before.id !== draft.id.trim()) doc.set('id', draft.id.trim());
  if (before.description !== draft.description.trim()) {
    if (draft.description.trim()) doc.set('description', draft.description.trim());
    else doc.delete('description');
  }
  if (before.tags.join('\n') !== draft.tags.join('\n')) {
    if (draft.tags.length > 0) {
      const tags = doc.createNode(draft.tags) as YAMLSeq;
      tags.flow = true;
      doc.set('tags', tags);
    } else {
      doc.delete('tags');
    }
  }
  placeAfterId(doc.contents, ['description', 'tags']);

  // The existing step nodes by their id, from every phase, so a step can keep its YAML.
  const nodes = new Map<string, YAMLMap>();
  // Where each step node was, and whether each section separates its steps with blank lines.
  const was = new Map<unknown, { phase: Phase; index: number }>();
  const spaced: Record<Phase, boolean> = { setup: false, steps: false, teardown: false };
  for (const phase of PHASES) {
    const seq = phaseSeq(doc, phase);
    const first = seq?.items[0];
    // A comment above a section's first step is read as the section's; give it to the step, so it moves with it.
    if (seq?.commentBefore && isMap(first)) {
      first.commentBefore = [seq.commentBefore, first.commentBefore].filter(Boolean).join('\n');
      seq.commentBefore = undefined;
    }
    (seq?.items ?? []).forEach((item, index) => {
      if (isMap(item)) nodes.set(text(item.get('id')), item);
      was.set(item, { phase, index });
      if (index > 0 && (item as { spaceBefore?: boolean }).spaceBefore) spaced[phase] = true;
    });
  }
  const spacedAnywhere = PHASES.some((p) => spaced[p]);
  const toWrite: string[] = [];
  /** Steps whose YAML is unchanged, so their original text can be kept exactly. */
  const untouched = new Set<string>();

  for (const phase of PHASES) {
    const steps = draft.steps.filter((s) => s.phase === phase);
    if (steps.length === 0 && phase !== 'steps') {
      doc.delete(phase);
      continue;
    }
    const items = steps.map((step) => {
      const old = step.origId !== null ? before.steps.find((b) => b.origId === step.origId) : undefined;
      const existing = step.origId !== null ? nodes.get(step.origId) : undefined;
      const sentence = step.sentence.trim();
      if (!existing || !old) {
        toWrite.push(step.id);
        return doc.createNode({ id: step.id, channel: step.channel, intent: sentence });
      }
      if (step.id !== step.origId) existing.set('id', step.id);
      const channelChanged = old.channel !== step.channel;
      const sentenceChanged = old.sentence.trim() !== sentence;
      if (channelChanged) existing.set('channel', step.channel);
      if (sentenceChanged) {
        if (old.sentenceIsName && step.sentenceIsName) existing.set('name', sentence);
        else existing.set('intent', sentence);
      }
      // A new intent or channel means the old details no longer fit: the Author writes the step again.
      const rewrite = channelChanged || (sentenceChanged && !(old.sentenceIsName && step.sentenceIsName));
      if (rewrite && old.written) stripDetails(existing);
      if (rewrite || !old.written) {
        if (sentence) toWrite.push(step.id);
      }
      if (!channelChanged && !sentenceChanged && step.id === step.origId) untouched.add(step.id);
      return existing;
    });
    // A step that moved or is new follows its section's blank-line style (or the file's, for a new section).
    items.forEach((item, index) => {
      const from = was.get(item);
      if (!from || from.phase !== phase || from.index !== index) {
        (item as { spaceBefore?: boolean }).spaceBefore = index > 0 && (phaseSeq(doc, phase) ? spaced[phase] : spacedAnywhere);
      }
    });
    const seq = phaseSeq(doc, phase);
    if (seq) {
      seq.items = items;
      // An empty list written as [] becomes a normal list once it has steps.
      if (items.length > 0) seq.flow = false;
    } else {
      doc.set(phase, doc.createNode(items));
    }
  }
  const printed = doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
  return { source: keepLines(source, keepUntouched(source, printed, untouched, changedKeys)), toWrite };
}

type Ranged = { range?: [number, number, number] | null };
const columnOf = (s: string, at: number): number => at - (s.lastIndexOf('\n', at - 1) + 1);

/**
 * The YAML library prints every value again in its own way (wrapping long lines, re-flowing `>` text). For steps
 * and top-level values that did not change, the original text is put back exactly. Only where it starts in the same
 * column, and only if the result still reads as the same flow; otherwise the printed text stays.
 */
function keepUntouched(source: string, printed: string, untouched: Set<string>, changedKeys: Set<string>): string {
  const a = parseDocument(source);
  const b = parseDocument(printed);
  if (!isMap(a.contents) || !isMap(b.contents)) return printed;
  const keyOf = (pair: { key: unknown }): string => text((pair.key as { value?: unknown })?.value ?? pair.key);
  const originalSteps = new Map<string, Ranged>();
  for (const phase of PHASES) {
    const seq = a.get(phase, true);
    if (isSeq(seq)) for (const item of seq.items) if (isMap(item)) originalSteps.set(text(item.get('id')), item as Ranged);
  }
  const swaps: { from: number; to: number; text: string }[] = [];
  const swap = (now: Ranged | undefined, then: Ranged | undefined) => {
    const r = now?.range;
    const o = then?.range;
    if (!r || !o || columnOf(printed, r[0]) !== columnOf(source, o[0])) return;
    swaps.push({ from: r[0], to: r[1], text: source.slice(o[0], o[1]) });
  };
  for (const pair of b.contents.items) {
    const key = keyOf(pair);
    if ((PHASES as string[]).includes(key)) {
      if (!isSeq(pair.value)) continue;
      for (const item of pair.value.items) {
        const id = isMap(item) ? text(item.get('id')) : '';
        if (untouched.has(id)) swap(item as Ranged, originalSteps.get(id));
      }
    } else if (!changedKeys.has(key)) {
      const then = a.contents.items.find((p) => keyOf(p) === key);
      swap(pair.value as Ranged, then?.value as Ranged);
    }
  }
  let out = printed;
  for (const s of swaps.sort((x, y) => y.from - x.from)) out = out.slice(0, s.from) + s.text + out.slice(s.to);
  try {
    const check = parseDocument(out);
    if (check.errors.length === 0 && JSON.stringify(check.toJS()) === JSON.stringify(b.toJS())) return out;
  } catch {
    // Fall through to the printed text.
  }
  return printed;
}

/**
 * A line in the shape the YAML library writes it: one space before a trailing comment, and no spaces inside inline
 * [ ] and { } (on lines whose value is an inline list or map).
 */
function shapeOf(line: string): string {
  const out = line.replace(/\s+#(?=[^"']*$)/, ' #');
  return /(:|^\s*-)\s+[[{]/.test(out) ? out.replace(/([[{]) +/g, '$1').replace(/ +([\]}])/g, '$1') : out;
}

/**
 * The YAML library writes every inline list and map in one style, but files mix them (`tags: [a, b]` next to
 * `request: { method: GET }`), and it puts one space before a trailing comment. Lines that only differ from an
 * original line in that spacing get the original back, so untouched lines keep their exact text.
 */
function keepLines(original: string, output: string): string {
  const exact = new Set(original.split('\n'));
  const byShape = new Map<string, string>();
  for (const line of exact) {
    const key = shapeOf(line);
    if (key !== line && !byShape.has(key)) byShape.set(key, line);
  }
  return output
    .split('\n')
    .map((line) => {
      if (exact.has(line)) return line;
      return byShape.get(shapeOf(line)) ?? line;
    })
    .join('\n');
}

/** The text of a new flow from the editor. */
export function newFlowSource(draft: EditorDraft): Applied {
  return applyDraft('flow: New test\nid: new-test\nsteps: []\n', draft);
}

/** Problems that stop the editor saving or asking the Author, keyed by step key ('' for the flow). */
export function checkDraft(draft: EditorDraft): Record<string, string> {
  const out: Record<string, string> = {};
  if (!draft.name.trim()) out['name'] = 'Give the test a name, for example "Agent cash-out".';
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(draft.id.trim())) out['id'] = 'The test id uses lowercase words separated by dots or hyphens, such as payments.cash-out.';
  if (!draft.steps.some((s) => s.phase === 'steps')) out['steps'] = 'Add at least one step.';
  const seen = new Set<string>();
  for (const s of draft.steps) {
    if (!s.sentence.trim()) out[s.key] = 'Write what this step should do, in a sentence.';
    else if (seen.has(s.id)) out[s.key] = `Two steps are called ${s.id}. Change one of them.`;
    else if (!/^[a-z][a-z0-9_]*$/.test(s.id)) out[s.key] = 'Step names (ids) start with a lowercase letter and use lowercase letters, digits and underscores.';
    seen.add(s.id);
  }
  return out;
}

/** The sentence with a question's answer added, so the Author can use it next time. */
export function withAnswer(sentence: string, answer: string): string {
  const s = sentence.trim().replace(/[.\s]+$/, '');
  const a = answer.trim().replace(/[.\s]+$/, '');
  return a ? `${s}. ${a.charAt(0).toUpperCase()}${a.slice(1)}.` : sentence;
}

/** What asking the Author to write one step sends to the API. Exploring needs an environment to run against. */
export interface AuthorRequest {
  file: string;
  content: string;
  stepId: string;
  environment?: string;
  explore?: boolean;
}

/** Body of POST /v1/projects/:p/flows/author for one step (build plan slices 4.5 and 6.8b). */
export function authorBody(input: AuthorRequest): { file: string; content: string; stepIds: string[]; environment?: string; explore?: true } {
  return {
    file: input.file,
    content: input.content,
    stepIds: [input.stepId],
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.explore && input.environment ? { explore: true as const } : {}),
  };
}

/** Shown next to the explore choice: what exploring does, in plain words (ADR 0039). */
export const EXPLORE_NOTE =
  'The earlier steps run for real against this environment, once for each step the Author writes, to find the page each web step starts on. Cleanup steps are not run, so use a test environment.';
