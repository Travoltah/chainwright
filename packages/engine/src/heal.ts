/**
 * Healing candidates by rules (build plan 12.3, ADR 0048 section 3). When a web action cannot find its element, the
 * page's elements are scored against the fingerprint the element had when the step last passed. Only a clear winner
 * becomes a candidate. Pure functions: the web adapter collects the page, this decides.
 */
import type { Target } from '@chainwright/flow-schema';
import type { ElementFingerprint } from './adapters/types.js';

/** What the page says about one element that might be the moved one: a fingerprint without the action's parts. */
export type ElementDescription = Omit<ElementFingerprint, 'action' | 'type' | 'target' | 'picture'>;

/** A candidate's score, with why. */
export interface ScoredElement {
  /** Its place in the list the page gave. */
  index: number;
  /** A short description, such as `button "Sign in"`. */
  description: string;
  /** From 0 to 1. */
  score: number;
  /** What matched and what did not, one point per feature. */
  evidence: string[];
}

/**
 * What a run does when a web action's element is missing (ADR 0048 section 4): `off` does not look, `suggest` names
 * the likely element and the step still errors, `use` also tries the action on it and the step passes, healed.
 */
export type HealMode = 'off' | 'suggest' | 'use';
export const HEAL_MODES: readonly HealMode[] = ['off', 'suggest', 'use'];

/** The outcome of a heal attempt, kept on the step (ADR 0048). */
export interface HealResult {
  /** The action's place in the step's actions, counting from 0. */
  action: number;
  /** The target that found nothing. */
  from: Target;
  /** The element that is most likely the one the step meant, with a target that finds only it. */
  candidate?: { target: Target; description: string; score: number; evidence: string[] };
  /** The best three elements, whether or not one became the candidate. */
  best: { description: string; score: number }[];
  /** Why there is no candidate, in plain words. */
  reason?: string;
  /** `heal: use`: the action was tried on the candidate and worked, so the step went on. A passed step with it is healed. */
  used?: boolean;
  /** `heal: use`: an earlier step of this flow run healed the same target, and this action used its new target. */
  carried?: boolean;
}

/** Where a run finds the fingerprints stored for its steps (the control plane's `element_fingerprints`). */
export interface Healer {
  /** The fingerprint of an action's element from the last run in which its step passed, if any. */
  fingerprint(place: { file: string; stepId: string; action: number }): Promise<ElementFingerprint | undefined>;
  /**
   * How alike in meaning, from 0 to 1, the fingerprint's name is to each of `names` (build plan 12.3c), when the
   * healer has an embedding model; undefined when it has none. One number per name, in order.
   */
  similarity?(place: { file: string; stepId: string; action: number }, fingerprint: ElementFingerprint, names: readonly string[]): Promise<number[] | undefined>;
  /**
   * The targets a person rejected as the fix for this action (build plan 12.4), as `targetKey` gives them: such a
   * candidate is neither proposed again nor used.
   */
  rejected?(place: { file: string; stepId: string; action: number }): Promise<string[]>;
}

/** A target as one string, the same for the same target: how proposals and rejections are matched. */
export function targetKey(target: Target): string {
  return JSON.stringify(target);
}

/** How many of the best elements by rules also have their names compared by meaning, when a model is set up. */
export const MEANING_POOL = 20;

/** A candidate needs at least this score, */
export const MIN_SCORE = 0.8;
/** and must be at least this far ahead of the next element. */
export const MIN_MARGIN = 0.1;

const FAMILIES: Record<string, string> = {
  button: 'press',
  link: 'press',
  menuitem: 'press',
  tab: 'press',
  textbox: 'field',
  searchbox: 'field',
  combobox: 'field',
  spinbutton: 'field',
  listbox: 'field',
  checkbox: 'check',
  radio: 'check',
  switch: 'check',
  option: 'option',
};

const TAG_FAMILIES: Record<string, string> = { a: 'press', button: 'press', input: 'field', textarea: 'field', select: 'field', option: 'option' };

/** Elements that can stand in for each other: a button may become a link, a text field a combobox, and so on. */
export function familyOf(e: { role?: string; tag: string; attributes: Record<string, string> }): string {
  if (e.role && FAMILIES[e.role]) return FAMILIES[e.role] as string;
  if (e.tag === 'input') {
    const type = e.attributes.type ?? 'text';
    if (type === 'checkbox' || type === 'radio') return 'check';
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'press';
  }
  return TAG_FAMILIES[e.tag] ?? 'other';
}

const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length] as number;
}

/** How alike two pieces of text are, from 0 to 1: the better of shared words and, for short text, spelling. */
export function similarity(a: string | undefined, b: string | undefined): number {
  const x = (a ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const y = (b ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!x || !y) return 0;
  if (x === y) return 1;
  const wx = new Set(words(x));
  const wy = new Set(words(y));
  const shared = [...wx].filter((w) => wy.has(w)).length;
  const union = new Set([...wx, ...wy]).size;
  const byWords = union === 0 ? 0 : shared / union;
  const longest = Math.max(x.length, y.length);
  const bySpelling = longest <= 40 ? 1 - editDistance(x, y) / longest : 0;
  return Math.max(byWords, bySpelling);
}

const round = (n: number): number => Math.round(n * 100) / 100;
const quote = (s: string): string => `"${s.length > 60 ? `${s.slice(0, 57)}...` : s}"`;

/** `button "Sign in"`, `textbox "Username"`, or the tag and text when there is no role. */
export function describeElement(e: { role?: string; name?: string; tag: string; text?: string }): string {
  const what = e.role ?? e.tag;
  const label = e.name ?? e.text;
  return label ? `${what} ${quote(label)}` : what;
}

/** The attributes compared one by one; test id, id and name count more and are scored on their own. */
const OTHER_ATTRIBUTES = ['type', 'placeholder', 'aria-label', 'title', 'alt', 'href'];

/**
 * Scores one element against the fingerprint. Each feature the fingerprint has adds its weight; the score is the
 * weighted share that matched, so a fingerprint without a test id is not marked down for it.
 */
export function scoreElement(fp: ElementFingerprint, e: ElementDescription, index: number, meaning?: number): ScoredElement {
  const parts: { weight: number; value: number; note: string }[] = [];
  const add = (weight: number, value: number, note: string): void => {
    parts.push({ weight, value, note });
  };
  for (const [attr, weight, label] of [
    ['data-testid', 0.3, 'test id'],
    ['id', 0.15, 'id'],
    ['name', 0.15, 'name attribute'],
  ] as const) {
    const want = fp.attributes[attr];
    if (want === undefined) continue;
    const got = e.attributes[attr];
    add(weight, got === want ? 1 : 0, got === want ? `same ${label} ${quote(want)}` : `${label} ${quote(want)} is ${got === undefined ? 'gone' : quote(got)}`);
  }
  if (fp.name) {
    // Names are compared by spelling and shared words, and by meaning when an embedding model is set up (12.3c):
    // "Send money" and "Submit" share no letters worth counting, but mean the same on a payment form.
    const bySpelling = similarity(fp.name, e.name);
    const byMeaning = e.name ? Math.min(1, Math.max(0, meaning ?? 0)) : 0;
    const s = Math.max(bySpelling, byMeaning);
    const how = byMeaning > bySpelling ? ' by meaning' : '';
    add(0.3, s, s === 1 && !how ? `same name ${quote(fp.name)}` : `name ${quote(e.name ?? '')} vs ${quote(fp.name)}: ${round(s)}${how}`);
  }
  if (fp.text && fp.text !== fp.name) {
    const s = similarity(fp.text, e.text);
    add(0.1, s, s === 1 ? 'same text' : `text ${round(s)}`);
  }
  if (fp.labels.length > 0) {
    const found = fp.labels.filter((l) => e.labels.some((m) => similarity(l, m) >= 0.8)).length / fp.labels.length;
    add(0.15, found, found === 1 ? `same labels ${fp.labels.map(quote).join(', ')}` : `labels ${round(found)}`);
  }
  if (fp.ancestors.length > 0) {
    const found = fp.ancestors.filter((a) => e.ancestors.includes(a)).length / fp.ancestors.length;
    add(0.15, found, found === 1 ? `inside the same ${fp.ancestors[0]}` : `containers ${round(found)}`);
  }
  const others = OTHER_ATTRIBUTES.filter((a) => fp.attributes[a] !== undefined);
  if (others.length > 0) {
    const same = others.filter((a) => e.attributes[a] === fp.attributes[a]);
    add(0.1, same.length / others.length, same.length === others.length ? `same ${others.join(', ')}` : `attributes ${same.length} of ${others.length}`);
  }
  if (fp.box && e.box) {
    const centre = (b: NonNullable<ElementFingerprint['box']>): [number, number] => [b.x + b.width / 2, b.y + b.height / 2];
    const [ax, ay] = centre(fp.box);
    const [bx, by] = centre(e.box);
    const near = Math.max(0, 1 - Math.hypot(ax - bx, ay - by) * 2);
    add(0.05, near, near > 0.9 ? 'same place on the page' : `place ${round(near)}`);
  }
  const step = Math.abs(fp.index - e.index);
  add(0.05, step === 0 ? 1 : step === 1 ? 0.5 : 0, step === 0 ? 'same position among its kind' : `position ${step} away`);

  const total = parts.reduce((n, p) => n + p.weight, 0);
  const score = total === 0 ? 0 : parts.reduce((n, p) => n + p.weight * p.value, 0) / total;
  return { index, description: describeElement(e), score: round(score), evidence: parts.map((p) => p.note) };
}

/**
 * The elements whose names are worth comparing by meaning: the MEANING_POOL best by rules that have a name, as
 * indexes into the page. Empty when the fingerprint has no name to compare.
 */
export function meaningPool(fp: ElementFingerprint, page: readonly ElementDescription[], ranked: readonly ScoredElement[]): number[] {
  if (!fp.name) return [];
  return ranked
    .filter((r) => page[r.index]?.name)
    .slice(0, MEANING_POOL)
    .map((r) => r.index);
}

/** Cosine similarity of two vectors of the same length, from -1 to 1; 0 when either is empty or all zeros. */
export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * Ranks the page's elements against the fingerprint. Elements of another family (a field for a button) are left
 * out, except for `read`, which may read any element. `meanings` holds, by page index, how alike in meaning an
 * element's name is to the fingerprint's (see meaningPool). Returns the scored elements, best first, and the winner when
 * it is clear: at least MIN_SCORE and MIN_MARGIN ahead of the next.
 */
export function rankElements(
  fp: ElementFingerprint,
  page: readonly ElementDescription[],
  meanings?: ReadonlyMap<number, number>,
): { ranked: ScoredElement[]; winner?: ScoredElement; reason?: string } {
  const family = familyOf(fp);
  const ranked = page
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => fp.type === 'read' || familyOf(e) === family)
    .map(({ e, i }) => scoreElement(fp, e, i, meanings?.get(i)))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const [first, second] = ranked;
  if (!first) return { ranked, reason: `Nothing on the page is like ${describeElement(fp)}` };
  if (first.score < MIN_SCORE) return { ranked, reason: `Nothing on the page is close enough to ${describeElement(fp)} (best ${first.description}, ${first.score})` };
  if (second && first.score - second.score < MIN_MARGIN) {
    return { ranked, reason: `${first.description} (${first.score}) and ${second.description} (${second.score}) are equally likely` };
  }
  return { ranked, winner: first };
}

/**
 * The targets to try for an element, most readable first (ADR 0048 section 3): role and name, label, test id,
 * placeholder, text, title, alt. Never CSS. The web adapter keeps the first that finds only this element.
 */
export function targetsFor(e: ElementDescription, labelText: string | undefined): Target[] {
  const out: Target[] = [];
  if (e.role && e.name) out.push({ role: e.role, name: e.name }, { role: e.role, name: e.name, exact: true });
  if (labelText) out.push({ label: labelText }, { label: labelText, exact: true });
  if (e.attributes['data-testid']) out.push({ testId: e.attributes['data-testid'] });
  if (e.attributes.placeholder) out.push({ placeholder: e.attributes.placeholder }, { placeholder: e.attributes.placeholder, exact: true });
  if (e.text && e.text.length <= 80) out.push({ text: e.text }, { text: e.text, exact: true });
  if (e.attributes.title) out.push({ title: e.attributes.title });
  if (e.attributes.alt) out.push({ alt: e.attributes.alt });
  return out;
}
