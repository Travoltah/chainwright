/**
 * Mobile step actions and element targets (ADR 0061). Each action is a map with exactly one key:
 *
 *   - launch                                        bring the app to the front    - launch: fresh   restart it, data cleared
 *   - tap: { role: button, name: Log in }
 *   - fill: { target: { placeholder: Agent ID }, value: "${data.agent}" }
 *   - press: back                                   back, enter, home or search
 *   - scroll: { to: { text: Statement }, direction: down }
 *   - swipe: left                                   up, down, left or right
 *   - hideKeyboard
 *   - waitFor: { text: Welcome }                    - waitFor: { target: ..., state: hidden }
 *   - expect: { target: ..., text | contains | visible | value | count | enabled }
 *   - read: { name: balance, target: ..., attribute?: content-desc }
 *   - screenshot: after login
 *
 * Targets find elements by what people see: role and name, accessibility label, text, hint, or test id
 * (resource-id / accessibility identifier), with XPath as a fallback. Documented in docs/guides/mobile.md.
 */
import { WebActionError } from './web.js';

export interface MobileTargetObject {
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  placeholder?: string;
  testId?: string;
  xpath?: string;
  exact?: boolean;
  nth?: number;
  within?: MobileTarget;
}
export type MobileTarget = MobileTargetObject;

export type MobileKey = 'back' | 'enter' | 'home' | 'search';
export type MobileDirection = 'up' | 'down' | 'left' | 'right';

export type MobileAction =
  | { type: 'launch'; fresh: boolean }
  | { type: 'tap'; target: MobileTarget }
  | { type: 'fill'; target: MobileTarget; value: string }
  | { type: 'press'; key: MobileKey }
  | { type: 'scroll'; to: MobileTarget; direction: MobileDirection }
  | { type: 'swipe'; direction: MobileDirection }
  | { type: 'hideKeyboard' }
  | { type: 'waitFor'; target: MobileTarget; state: 'visible' | 'hidden' }
  | {
      type: 'expect';
      target: MobileTarget;
      text?: string;
      contains?: string;
      visible?: boolean;
      value?: string;
      count?: number;
      enabled?: boolean;
    }
  | { type: 'read'; name: string; target: MobileTarget; attribute?: string }
  | { type: 'screenshot'; label: string };

export const MOBILE_ACTIONS = ['launch', 'tap', 'fill', 'press', 'scroll', 'swipe', 'hideKeyboard', 'waitFor', 'expect', 'read', 'screenshot'] as const;
/** Roles a mobile element can have, from its class (ADR 0061 section 4). */
export const MOBILE_ROLES = ['button', 'textbox', 'checkbox', 'switch', 'radio', 'image', 'text', 'link'] as const;
export const MOBILE_KEYS: readonly MobileKey[] = ['back', 'enter', 'home', 'search'];
export const MOBILE_DIRECTIONS: readonly MobileDirection[] = ['up', 'down', 'left', 'right'];

const LOCATOR_KEYS = ['role', 'label', 'text', 'placeholder', 'testId', 'xpath'] as const;
const TARGET_KEYS = new Set<string>([...LOCATOR_KEYS, 'name', 'exact', 'nth', 'within']);
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number';

function requireKeys(raw: Record<string, unknown>, allowed: string[], at: (string | number)[]): void {
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) throw new WebActionError(`Unknown key "${k}". Use: ${allowed.join(', ')}`, [...at, k]);
  }
}

/** Parses a mobile target, throwing WebActionError with a plain message and location on mistakes. */
export function parseMobileTarget(raw: unknown, at: (string | number)[]): MobileTarget {
  if (!isObject(raw)) {
    throw new WebActionError('A mobile target is a map such as { role: button, name: Log in } or { text: Balance }', at);
  }
  for (const k of Object.keys(raw)) {
    if (!TARGET_KEYS.has(k)) {
      const css = k === 'css' ? ' Mobile screens have no CSS; use xpath as the fallback.' : '';
      throw new WebActionError(`Unknown target key "${k}". Use one of: ${[...TARGET_KEYS].join(', ')}.${css}`, [...at, k]);
    }
  }
  const locators = LOCATOR_KEYS.filter((k) => raw[k] !== undefined);
  if (locators.length !== 1) {
    throw new WebActionError(
      locators.length === 0
        ? `A target needs one of: ${LOCATOR_KEYS.join(', ')}`
        : `A target uses one way to find the element; found ${locators.join(' and ')}`,
      at,
    );
  }
  const out: MobileTargetObject = {};
  for (const k of LOCATOR_KEYS) {
    if (raw[k] === undefined) continue;
    if (!text(raw[k]) || String(raw[k]).trim() === '') throw new WebActionError(`"${k}" must be text`, [...at, k]);
    out[k] = String(raw[k]);
  }
  if (out.role && !(MOBILE_ROLES as readonly string[]).includes(out.role)) {
    throw new WebActionError(`"${out.role}" is not a mobile role. Use one of: ${MOBILE_ROLES.join(', ')}`, [...at, 'role']);
  }
  if (raw['name'] !== undefined) {
    if (!out.role) throw new WebActionError('"name" goes with "role", e.g. { role: button, name: Log in }', [...at, 'name']);
    if (!text(raw['name'])) throw new WebActionError('"name" must be text', [...at, 'name']);
    out.name = String(raw['name']);
  }
  if (raw['exact'] !== undefined) {
    if (typeof raw['exact'] !== 'boolean') throw new WebActionError('"exact" must be true or false', [...at, 'exact']);
    out.exact = raw['exact'];
  }
  if (raw['nth'] !== undefined) {
    const n = raw['nth'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new WebActionError('"nth" is a position counting from 0', [...at, 'nth']);
    out.nth = n;
  }
  if (raw['within'] !== undefined) out.within = parseMobileTarget(raw['within'], [...at, 'within']);
  return out;
}

function direction(v: unknown, at: (string | number)[]): MobileDirection {
  if (typeof v !== 'string' || !(MOBILE_DIRECTIONS as readonly string[]).includes(v)) {
    throw new WebActionError(`direction is one of: ${MOBILE_DIRECTIONS.join(', ')}`, at);
  }
  return v as MobileDirection;
}

/** Parses one mobile action, throwing WebActionError with a plain message and location on mistakes. */
export function parseMobileAction(raw: unknown): MobileAction {
  // A bare word is an action without settings: `- launch`, `- hideKeyboard`.
  if (raw === 'launch') return { type: 'launch', fresh: false };
  if (raw === 'hideKeyboard') return { type: 'hideKeyboard' };
  if (!isObject(raw)) throw new WebActionError('Each action is a map with one key, such as { tap: { text: Save } }, or the word launch or hideKeyboard');
  const keys = Object.keys(raw);
  if (keys.length !== 1) {
    throw new WebActionError(`Each action has exactly one key (${MOBILE_ACTIONS.join(', ')}); found ${keys.length ? keys.join(', ') : 'none'}`);
  }
  const type = keys[0] as string;
  const v = raw[type];
  const at = [type];
  switch (type) {
    case 'launch':
      if (v === null || v === undefined) return { type, fresh: false };
      if (v !== 'fresh') throw new WebActionError('launch takes nothing, or "fresh" to restart the app with its data cleared', at);
      return { type, fresh: true };
    case 'hideKeyboard':
      if (v !== null && v !== undefined) throw new WebActionError('hideKeyboard takes nothing: write - hideKeyboard', at);
      return { type };
    case 'tap':
      return { type, target: parseMobileTarget(v, at) };
    case 'fill': {
      if (!isObject(v)) throw new WebActionError('fill needs { target, value }', at);
      requireKeys(v, ['target', 'value'], at);
      if (!text(v['value'])) throw new WebActionError('fill needs a value', [...at, 'value']);
      return { type, target: parseMobileTarget(v['target'], [...at, 'target']), value: String(v['value']) };
    }
    case 'press':
      if (typeof v !== 'string' || !(MOBILE_KEYS as readonly string[]).includes(v)) {
        throw new WebActionError(`press needs one of: ${MOBILE_KEYS.join(', ')}`, at);
      }
      return { type, key: v as MobileKey };
    case 'scroll': {
      if (!isObject(v) || v['to'] === undefined) throw new WebActionError('scroll needs { to: <target> }, and optionally direction: up, down, left or right', at);
      requireKeys(v, ['to', 'direction'], at);
      return { type, to: parseMobileTarget(v['to'], [...at, 'to']), direction: v['direction'] === undefined ? 'down' : direction(v['direction'], [...at, 'direction']) };
    }
    case 'swipe':
      return { type, direction: direction(v, at) };
    case 'waitFor': {
      if (isObject(v) && 'target' in v) {
        requireKeys(v, ['target', 'state'], at);
        const state = v['state'] ?? 'visible';
        if (state !== 'visible' && state !== 'hidden') throw new WebActionError('state is visible or hidden', [...at, 'state']);
        return { type, target: parseMobileTarget(v['target'], [...at, 'target']), state };
      }
      return { type, target: parseMobileTarget(v, at), state: 'visible' };
    }
    case 'expect': {
      const fields = ['text', 'contains', 'visible', 'value', 'count', 'enabled'];
      if (!isObject(v)) throw new WebActionError(`expect needs { target, and one of ${fields.join(', ')} }`, at);
      if (v['screenshot'] !== undefined) throw new WebActionError('Visual checks are not built for mobile steps yet; take a screenshot: with a label instead', [...at, 'screenshot']);
      requireKeys(v, ['target', ...fields], at);
      const checks = fields.filter((k) => v[k] !== undefined);
      if (checks.length === 0) throw new WebActionError(`expect needs one of: ${fields.join(', ')}`, at);
      const out: Extract<MobileAction, { type: 'expect' }> = { type, target: parseMobileTarget(v['target'], [...at, 'target']) };
      for (const k of ['text', 'contains', 'value'] as const) {
        if (v[k] === undefined) continue;
        if (!text(v[k])) throw new WebActionError(`"${k}" must be text`, [...at, k]);
        out[k] = String(v[k]);
      }
      for (const k of ['visible', 'enabled'] as const) {
        if (v[k] === undefined) continue;
        if (typeof v[k] !== 'boolean') throw new WebActionError(`"${k}" must be true or false`, [...at, k]);
        out[k] = v[k];
      }
      if (v['count'] !== undefined) {
        const c = v['count'];
        if (typeof c !== 'number' || !Number.isInteger(c) || c < 0) throw new WebActionError('"count" must be a whole number', [...at, 'count']);
        out.count = c;
      }
      return out;
    }
    case 'read': {
      if (!isObject(v)) throw new WebActionError('read needs { name, target }', at);
      requireKeys(v, ['name', 'target', 'attribute'], at);
      if (typeof v['name'] !== 'string' || !NAME_PATTERN.test(v['name'])) {
        throw new WebActionError('read needs a name such as balance (letters, digits and _)', [...at, 'name']);
      }
      if (v['attribute'] !== undefined && typeof v['attribute'] !== 'string') {
        throw new WebActionError('"attribute" must be text, such as content-desc', [...at, 'attribute']);
      }
      const read: Extract<MobileAction, { type: 'read' }> = { type, name: v['name'], target: parseMobileTarget(v['target'], [...at, 'target']) };
      if (typeof v['attribute'] === 'string') read.attribute = v['attribute'];
      return read;
    }
    case 'screenshot':
      if (typeof v !== 'string' || !v.trim()) throw new WebActionError('screenshot needs a short label, such as "after login"', at);
      return { type, label: v };
    default:
      throw new WebActionError(`Unknown action "${type}". Use one of: ${MOBILE_ACTIONS.join(', ')}`);
  }
}

/** Readable form of a mobile target: button "Log in", text "Balance", test id "amount" #2 in … */
export function describeMobileTarget(t: MobileTarget): string {
  const q = (s: string): string => JSON.stringify(s);
  let s = '';
  if (t.role) s = t.name !== undefined ? `${t.role} ${q(t.name)}` : t.role;
  else if (t.label !== undefined) s = `label ${q(t.label)}`;
  else if (t.text !== undefined) s = `text ${q(t.text)}`;
  else if (t.placeholder !== undefined) s = `hint ${q(t.placeholder)}`;
  else if (t.testId !== undefined) s = `test id ${q(t.testId)}`;
  else if (t.xpath !== undefined) s = `xpath ${t.xpath}`;
  if (t.nth !== undefined) s += ` #${t.nth + 1}`;
  if (t.within) s += ` in ${describeMobileTarget(t.within)}`;
  return s;
}

/** Readable form of a mobile action for transcripts and messages. */
export function describeMobileAction(a: MobileAction): string {
  switch (a.type) {
    case 'launch':
      return a.fresh ? 'launch the app fresh' : 'launch the app';
    case 'tap':
      return `tap ${describeMobileTarget(a.target)}`;
    case 'fill':
      return `fill ${describeMobileTarget(a.target)} with ${JSON.stringify(a.value)}`;
    case 'press':
      return `press ${a.key}`;
    case 'scroll':
      return `scroll ${a.direction} to ${describeMobileTarget(a.to)}`;
    case 'swipe':
      return `swipe ${a.direction}`;
    case 'hideKeyboard':
      return 'hide the keyboard';
    case 'waitFor':
      return `wait for ${describeMobileTarget(a.target)}${a.state === 'hidden' ? ' to go' : ''}`;
    case 'expect':
      return `expect ${describeMobileTarget(a.target)}`;
    case 'read':
      return `read ${describeMobileTarget(a.target)} as ${a.name}`;
    case 'screenshot':
      return `screenshot "${a.label}"`;
  }
}
