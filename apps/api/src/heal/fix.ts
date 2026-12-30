/**
 * Accepting a proposed fix (build plan 12.4b, ADR 0048 section 5): the one target of one action of one step changes
 * in the flow file, and nothing else. The YAML document finds the target's place (ADR 0027), and only that span of
 * text is replaced, so comments, spacing and the other steps stay exactly as they were.
 */
import { isDeepStrictEqual } from 'node:util';
import { parseMobileAction, parseMobileTarget, parseTarget, parseWebAction, type MobileAction, type MobileTarget, type Target, type WebAction } from '@chainwright/flow-schema';
import { Document, isCollection, isMap, isSeq, parseDocument, type Node, type Pair } from 'yaml';

const PHASES = ['setup', 'steps', 'teardown'] as const;

export interface TargetFix {
  stepId: string;
  /** The action's place in the step's actions, counting from 0. */
  action: number;
  /** The target the run did not find; the file must still have it there. */
  from: unknown;
  /** The target that replaces it. */
  to: unknown;
}

/** The new file text, or why the fix no longer fits the file (the proposal is then stale). */
export type FixOutcome = { content: string } | { stale: string };

/** A target as the messages show it, with its keys in the flow format's order when it is a valid target. */
function shown(target: unknown): string {
  let ordered = target;
  try {
    ordered = parseTarget(target, []);
  } catch {
    // Shown as it is.
  }
  return typeof ordered === 'string' ? ordered : JSON.stringify(ordered);
}

/** Where an action keeps its target: the action's value itself (`click: { role: ... }`), or its `target` key. */
function targetPair(actionValue: Node | null, parsed: WebAction | MobileAction): { holder: 'value' } | { holder: 'key'; pair: Pair } | undefined {
  if (!('target' in parsed) || parsed.target === undefined) return undefined;
  if (isMap(actionValue)) {
    const pair = actionValue.items.find((p) => (isScalarKey(p.key) ? p.key.value : p.key) === 'target');
    if (pair) return { holder: 'key', pair: pair as Pair };
  }
  return { holder: 'value' };
}

const isScalarKey = (key: unknown): key is { value: unknown } => key !== null && typeof key === 'object' && 'value' in key;

/**
 * The text of `to` in the style of the text it replaces: a block map stays a block map at the same indent; otherwise
 * one flow map, with spaces inside the braces when the old one had them (or the file uses them).
 */
function written(source: string, old: Node, to: Target | MobileTarget): string {
  const [start, end] = old.range ?? [0, 0];
  const before = source.slice(start, end);
  if (isCollection(old) && !old.flow) {
    const indent = ' '.repeat(start - (source.lastIndexOf('\n', start - 1) + 1));
    const block = new Document(to).toString({ lineWidth: 0 }).replace(/\n$/, '');
    return block.split('\n').join(`\n${indent}`) + (before.endsWith('\n') ? '\n' : '');
  }
  const padded = before.startsWith('{') ? before.startsWith('{ ') : !/{[^\s}]/.test(source) || /{ /.test(source);
  const doc = new Document(to);
  if (isCollection(doc.contents)) doc.contents.flow = true;
  return doc.toString({ flowCollectionPadding: padded, lineWidth: 0 }).replace(/\n$/, '');
}

export function applyTargetFix(source: string, fix: TargetFix): FixOutcome {
  const doc = parseDocument(source);
  if (doc.errors.length > 0) return { stale: 'the flow file is no longer valid YAML' };
  let step: Node | undefined;
  for (const phase of PHASES) {
    const list = doc.get(phase, true);
    if (!isSeq(list)) continue;
    step = list.items.find((s): s is Node => isMap(s) && s.get('id') === fix.stepId) as Node | undefined;
    if (step) break;
  }
  if (!isMap(step)) return { stale: `the flow no longer has a step "${fix.stepId}"` };
  // Mobile steps have their own targets and actions (ADR 0061); web steps the rest.
  const mobile = step.get('channel') === 'mobile';
  let to: Target | MobileTarget;
  try {
    // Also puts the keys back in the order the flow format writes them (stored targets come back reordered).
    to = mobile ? parseMobileTarget(fix.to, []) : parseTarget(fix.to, []);
  } catch {
    return { stale: `the proposed target ${shown(fix.to)} is not a valid target` };
  }
  const actions = step.get('actions', true);
  const action = isSeq(actions) ? actions.items[fix.action] : undefined;
  if (!isMap(action) || action.items.length !== 1) return { stale: `step "${fix.stepId}" no longer has action ${fix.action + 1}` };

  let parsed: WebAction | MobileAction;
  try {
    parsed = mobile ? parseMobileAction(action.toJSON()) : parseWebAction(action.toJSON());
  } catch {
    return { stale: `action ${fix.action + 1} of step "${fix.stepId}" is no longer a valid ${mobile ? 'mobile' : 'web'} action` };
  }
  const pair = action.items[0] as Pair<unknown, Node | null>;
  const at = targetPair(pair.value, parsed);
  if (!at || !('target' in parsed) || !isDeepStrictEqual(parsed.target, fix.from)) {
    return { stale: `action ${fix.action + 1} of step "${fix.stepId}" no longer targets ${shown(fix.from)}` };
  }
  const old = at.holder === 'value' ? pair.value : (at.pair.value as Node | null);
  if (!old?.range) return { stale: `action ${fix.action + 1} of step "${fix.stepId}" has no target to change` };
  const [start, end] = old.range;
  return { content: source.slice(0, start) + written(source, old, to) + source.slice(end) };
}
