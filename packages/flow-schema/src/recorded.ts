/**
 * Recorded web steps as flow text (build plan 17.1 and 17.2, ADR 0060): actions written one per line, and a flow
 * file with the recorded step, new or added at the end of `steps:` with the rest of the file unchanged. Shared by
 * `cw record` and the API's recording sessions.
 */
import { isMap, isSeq, parseDocument } from 'yaml';
import { parseFlow } from './parse.js';
import { FLOW_ID_PATTERN, STEP_ID_PATTERN } from './schema.js';

/** One action as it is written in a flow: `{ click: target }`, `{ fill: { target, value } }`, and so on. */
/** One recorded action: a map with one key, or a bare word such as `launch` for mobile steps. */
export type RecordedAction = Record<string, unknown> | string;

const PLAIN = /^[A-Za-z_][A-Za-z0-9 _.\/!'()-]*$/;
/** Relative addresses such as /todo or /pay?x=1 are plain YAML too. */
const PATH = /^\/[A-Za-z0-9_.\/?=&%~+-]*$/;
const RESERVED = /^(?:true|false|yes|no|on|off|null|y|n)$/i;

/** A scalar for a YAML flow map: plain when safe, otherwise double-quoted (JSON strings are valid YAML). */
function scalar(v: unknown): string {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v ?? '');
  return (PLAIN.test(s) && !RESERVED.test(s) && !s.endsWith(' ')) || PATH.test(s) ? s : JSON.stringify(s);
}

function inline(v: unknown): string {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const parts = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined && x !== null)
      .map(([k, x]) => `${k}: ${inline(x)}`);
    return `{ ${parts.join(', ')} }`;
  }
  return scalar(v);
}

/** The actions as YAML list items, one per line: `- click: { role: button, name: Log in }`, or `- launch`. */
export function actionsYaml(actions: readonly RecordedAction[], indent = ''): string {
  return actions
    .map((a) => {
      if (typeof a === 'string') return `${indent}- ${a}`;
      const [[name, value]] = Object.entries(a) as [[string, unknown]];
      return `${indent}- ${name}: ${inline(value)}`;
    })
    .join('\n');
}

/** The channels a recording can be written for: web (ADR 0060) and mobile (ADR 0062). */
export type RecordedChannel = 'web' | 'mobile';

/** Why a recorded step cannot be written into a file, in plain words. */
export class RecordedFlowError extends Error {}

/** A flow id and title from a file name: todo-app.flow.yaml -> recorded.todo-app, "Todo app". */
export function recordedFlowNames(file: string): { id: string; title: string } {
  const stem = (file.split('/').pop() ?? file).replace(/\.flow\.ya?ml$/, '');
  const words = stem.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const slug = words.join('-').replace(/^[^a-z]+/, '');
  const id = `recorded.${slug || 'flow'}`;
  const title = words.length ? words.join(' ').replace(/^./, (c) => c.toUpperCase()) : 'Recorded flow';
  return { id: FLOW_ID_PATTERN.test(id) ? id : 'recorded.flow', title };
}

/**
 * The step id a recording gets in a file: `wanted` (an error if taken), else `recorded`, `recorded_2`, … The file
 * must be a valid flow when it exists.
 */
export function recordedStepId(existing: string | undefined, file: string, wanted?: string): string {
  if (wanted !== undefined && !STEP_ID_PATTERN.test(wanted)) {
    throw new RecordedFlowError(`"${wanted}" is not a step id: start with a lowercase letter and use lowercase letters, digits and underscores.`);
  }
  if (existing === undefined) return wanted ?? 'recorded';
  const parsed = parseFlow(existing);
  if (!parsed.flow) throw new RecordedFlowError(`${file} has errors; fix them before recording into it, or record into a new file.`);
  const ids = new Set([...parsed.flow.setup, ...parsed.flow.steps, ...parsed.flow.teardown].map((s) => s.id));
  if (wanted !== undefined) {
    if (ids.has(wanted)) throw new RecordedFlowError(`${file} already has a step "${wanted}". Choose another id.`);
    return wanted;
  }
  let id = 'recorded';
  for (let n = 2; ids.has(id); n++) id = `recorded_${n}`;
  return id;
}

function stepText(id: string, channel: RecordedChannel, actions: readonly RecordedAction[], indent: string, today: string, timeout?: string): string {
  return [
    `${indent}# Recorded on ${today}. Add checks (expect) for what should be true afterwards.`,
    `${indent}- id: ${id}`,
    `${indent}  channel: ${channel}`,
    ...(timeout ? [`${indent}  timeout: ${timeout}`] : []),
    `${indent}  actions:`,
    actionsYaml(actions, `${indent}    `),
  ].join('\n');
}

/**
 * The flow file with a recorded web step: a new flow when `existing` is undefined, else the step added at the end of
 * `steps:`, indented like the others, with everything else as it was. The result is validated.
 */
export function recordedFlowText(options: {
  existing?: string;
  file: string;
  stepId?: string;
  channel?: RecordedChannel;
  /** The step's timeout, such as 2m for a mobile step that starts the app. */
  timeout?: string;
  actions: readonly RecordedAction[];
  today: string;
}): { text: string; stepId: string } {
  const { existing, file, actions, today } = options;
  const channel = options.channel ?? 'web';
  const stepId = recordedStepId(existing, file, options.stepId);
  let text: string;
  if (existing === undefined) {
    const { id, title } = recordedFlowNames(file);
    text = [`flow: ${title}`, `id: ${id}`, 'steps:', stepText(stepId, channel, actions, '  ', today, options.timeout), ''].join('\n');
  } else {
    const doc = parseDocument(existing);
    const steps = isMap(doc.contents) ? doc.contents.get('steps', true) : undefined;
    if (!isSeq(steps) || steps.flow || !steps.range || steps.items.length === 0) {
      throw new RecordedFlowError(`A recorded step is added to a "steps:" list written one item per line; ${file} writes it another way. Record into a new file instead.`);
    }
    const firstAt = (steps.items[0] as { range?: [number, number, number] }).range?.[0] ?? steps.range[0];
    const lineStart = existing.lastIndexOf('\n', firstAt) + 1;
    const indent = ' '.repeat(Math.max(0, existing.indexOf('-', lineStart) - lineStart));
    const at = steps.range[1];
    const before = existing.slice(0, at).replace(/\s*$/, '');
    text = `${before}\n${stepText(stepId, channel, actions, indent, today, options.timeout)}\n${existing.slice(at).replace(/^\s*\n?/, '')}`;
    if (!text.endsWith('\n')) text += '\n';
  }
  const check = parseFlow(text);
  if (!check.flow) {
    const first = check.issues.find((i) => i.level === 'error');
    throw new RecordedFlowError(`The recorded step did not make a valid flow (${first?.message ?? 'unknown problem'}), so nothing was written.`);
  }
  return { text, stepId };
}
