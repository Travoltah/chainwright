/**
 * Web step actions and element targets. Each action is a map with exactly one key:
 *
 *   - goto: /login                                   open a page (relative to web.baseUrl)
 *   - click: { role: button, name: Log in }
 *   - fill: { target: { label: Username }, value: "${env.user}" }
 *   - select: { target: { label: Country }, option: Kenya }
 *   - check: { label: Remember me }      - uncheck: ...
 *   - press: Enter                       - press: { key: Enter, target: ... }
 *   - waitFor: { text: Welcome }         - waitFor: { target: ..., state: hidden }
 *   - expect: { target: ..., text | contains | visible | value | count }
 *   - expect: { screenshot: checkout, target?, mask?: [...], tolerance?: 0.01, fullPage? }   a visual check
 *   - expect: { screenshot: checkout, figma: { frame: <link>, token: "${secrets.figma_token}" } }   against a design
 *   - read: { name: status, target: ..., attribute: href }
 *   - screenshot: after login
 *
 * Targets find elements the way a person describes them (role and name, label, text, test id),
 * with CSS as a fallback, or a Playwright selector string. Documented in docs/guides/web.md.
 */
import { figmaFrameLink } from './figma.js';

export interface TargetObject {
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  testId?: string;
  placeholder?: string;
  title?: string;
  alt?: string;
  css?: string;
  exact?: boolean;
  nth?: number;
  within?: Target;
}
export type Target = string | TargetObject;

export type WebAction =
  | { type: 'goto'; url: string }
  | { type: 'click'; target: Target }
  | { type: 'fill'; target: Target; value: string }
  | { type: 'select'; target: Target; option: string }
  | { type: 'check'; target: Target }
  | { type: 'uncheck'; target: Target }
  | { type: 'press'; key: string; target?: Target }
  | { type: 'waitFor'; target: Target; state: 'visible' | 'hidden' | 'attached' | 'detached' }
  | {
      type: 'expect';
      target: Target;
      text?: string;
      contains?: string;
      visible?: boolean;
      value?: string;
      count?: number;
    }
  | {
      /** A visual check (build plan 16.1): the page, or `target`, compared with the baseline screenshot `name`. */
      type: 'expectScreenshot';
      name: string;
      target?: Target;
      /** Areas painted over in both the baseline and the screenshot, such as a clock or an ad. */
      mask: Target[];
      /** The share of pixels that may differ, from 0 to 1. */
      tolerance: number;
      fullPage: boolean;
      /** Compare with this Figma frame instead of a stored baseline (build plan 16.3, ADR 0059). */
      figma?: { frame: string; token: string };
    }
  | { type: 'read'; name: string; target: Target; attribute?: string }
  | { type: 'screenshot'; label: string };

export const WEB_ACTIONS = ['goto', 'click', 'fill', 'select', 'check', 'uncheck', 'press', 'waitFor', 'expect', 'read', 'screenshot'] as const;

const LOCATOR_KEYS = ['role', 'label', 'text', 'testId', 'placeholder', 'title', 'alt', 'css'] as const;
const TARGET_KEYS = new Set<string>([...LOCATOR_KEYS, 'name', 'exact', 'nth', 'within']);
const ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'button', 'cell', 'checkbox', 'columnheader', 'combobox', 'dialog', 'grid', 'gridcell',
  'heading', 'img', 'link', 'list', 'listbox', 'listitem', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'navigation', 'option', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup',
  'rowheader', 'search', 'searchbox', 'slider', 'spinbutton', 'status', 'switch', 'tab', 'table', 'tablist',
  'tabpanel', 'textbox', 'tooltip', 'tree', 'treeitem', 'banner', 'main', 'form', 'article', 'complementary',
  'contentinfo', 'paragraph', 'separator', 'toolbar',
]);
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Screenshot names, used in baseline file names: letters, digits, "-" and "_". */
/** How a flow names the Figma token of a visual check: only as a secret (ADR 0059). */
export const FIGMA_TOKEN_REFERENCE = /^\$\{\s*secrets\.[A-Za-z_][A-Za-z0-9_]*\s*\}$/;
export const SCREENSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export class WebActionError extends Error {
  constructor(
    message: string,
    /** Location inside the action, e.g. ["click", "role"]. */
    readonly at: (string | number)[] = [],
  ) {
    super(message);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number';

export function parseTarget(raw: unknown, at: (string | number)[]): Target {
  if (typeof raw === 'string') {
    if (!raw.trim()) throw new WebActionError('A target cannot be empty', at);
    return raw;
  }
  if (!isObject(raw)) {
    throw new WebActionError('A target is a selector text or a map such as { role: button, name: Log in }', at);
  }
  for (const k of Object.keys(raw)) {
    if (!TARGET_KEYS.has(k)) {
      throw new WebActionError(`Unknown target key "${k}". Use one of: ${[...TARGET_KEYS].join(', ')}`, [...at, k]);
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
  const out: TargetObject = {};
  for (const k of LOCATOR_KEYS) {
    if (raw[k] === undefined) continue;
    if (!text(raw[k]) || String(raw[k]).trim() === '') throw new WebActionError(`"${k}" must be text`, [...at, k]);
    out[k] = String(raw[k]);
  }
  if (out.role && !ARIA_ROLES.has(out.role)) {
    throw new WebActionError(`"${out.role}" is not a known role. Common roles: button, link, textbox, checkbox, heading, row, cell`, [...at, 'role']);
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
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      throw new WebActionError('"nth" is a position counting from 0', [...at, 'nth']);
    }
    out.nth = n;
  }
  if (raw['within'] !== undefined) out.within = parseTarget(raw['within'], [...at, 'within']);
  return out;
}

function requireKeys(raw: Record<string, unknown>, allowed: string[], at: (string | number)[]): void {
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) throw new WebActionError(`Unknown key "${k}". Use: ${allowed.join(', ')}`, [...at, k]);
  }
}

/** Parses one action, throwing WebActionError with a plain message and location on mistakes. */
export function parseWebAction(raw: unknown): WebAction {
  if (!isObject(raw)) throw new WebActionError(`Each action is a map with one key, such as { click: { text: Save } }`);
  const keys = Object.keys(raw);
  if (keys.length !== 1) {
    throw new WebActionError(`Each action has exactly one key (${WEB_ACTIONS.join(', ')}); found ${keys.length ? keys.join(', ') : 'none'}`);
  }
  const type = keys[0] as string;
  const v = raw[type];
  const at = [type];
  switch (type) {
    case 'goto':
      if (typeof v !== 'string' || !v.trim()) throw new WebActionError('goto needs a URL or a path such as /login', at);
      return { type, url: v };
    case 'click':
    case 'check':
    case 'uncheck':
      return { type, target: parseTarget(v, at) };
    case 'fill': {
      if (!isObject(v)) throw new WebActionError('fill needs { target, value }', at);
      requireKeys(v, ['target', 'value'], at);
      if (!text(v['value'])) throw new WebActionError('fill needs a value', [...at, 'value']);
      return { type, target: parseTarget(v['target'], [...at, 'target']), value: String(v['value']) };
    }
    case 'select': {
      if (!isObject(v)) throw new WebActionError('select needs { target, option }', at);
      requireKeys(v, ['target', 'option'], at);
      if (!text(v['option'])) throw new WebActionError('select needs an option (its label or value)', [...at, 'option']);
      return { type, target: parseTarget(v['target'], [...at, 'target']), option: String(v['option']) };
    }
    case 'press': {
      if (typeof v === 'string' && v.trim()) return { type, key: v };
      if (!isObject(v)) throw new WebActionError('press needs a key such as Enter, or { key, target }', at);
      requireKeys(v, ['key', 'target'], at);
      if (typeof v['key'] !== 'string' || !v['key']) throw new WebActionError('press needs a key such as Enter or Tab', [...at, 'key']);
      return v['target'] === undefined
        ? { type, key: v['key'] }
        : { type, key: v['key'], target: parseTarget(v['target'], [...at, 'target']) };
    }
    case 'waitFor': {
      if (isObject(v) && 'target' in v) {
        requireKeys(v, ['target', 'state'], at);
        const state = v['state'] ?? 'visible';
        if (state !== 'visible' && state !== 'hidden' && state !== 'attached' && state !== 'detached') {
          throw new WebActionError('state is one of: visible, hidden, attached, detached', [...at, 'state']);
        }
        return { type, target: parseTarget(v['target'], [...at, 'target']), state };
      }
      return { type, target: parseTarget(v, at), state: 'visible' };
    }
    case 'expect': {
      if (!isObject(v)) throw new WebActionError('expect needs { target, and one of text, contains, visible, value, count }, or { screenshot: name }', at);
      if (v['screenshot'] !== undefined) return parseScreenshotCheck(v, at);
      requireKeys(v, ['target', 'text', 'contains', 'visible', 'value', 'count'], at);
      const checks = ['text', 'contains', 'visible', 'value', 'count'].filter((k) => v[k] !== undefined);
      if (checks.length === 0) throw new WebActionError('expect needs one of: text, contains, visible, value, count', at);
      const out: Extract<WebAction, { type: 'expect' }> = { type, target: parseTarget(v['target'], [...at, 'target']) };
      for (const k of ['text', 'contains', 'value'] as const) {
        if (v[k] === undefined) continue;
        if (!text(v[k])) throw new WebActionError(`"${k}" must be text`, [...at, k]);
        out[k] = String(v[k]);
      }
      if (v['visible'] !== undefined) {
        if (typeof v['visible'] !== 'boolean') throw new WebActionError('"visible" must be true or false', [...at, 'visible']);
        out.visible = v['visible'];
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
        throw new WebActionError('read needs a name such as status (letters, digits and _)', [...at, 'name']);
      }
      if (v['attribute'] !== undefined && typeof v['attribute'] !== 'string') {
        throw new WebActionError('"attribute" must be text, such as href', [...at, 'attribute']);
      }
      const read: Extract<WebAction, { type: 'read' }> = { type, name: v['name'], target: parseTarget(v['target'], [...at, 'target']) };
      if (typeof v['attribute'] === 'string') read.attribute = v['attribute'];
      return read;
    }
    case 'screenshot':
      if (typeof v !== 'string' || !v.trim()) throw new WebActionError('screenshot needs a short label, such as "after login"', at);
      return { type, label: v };
    default:
      throw new WebActionError(`Unknown action "${type}". Use one of: ${WEB_ACTIONS.join(', ')}`);
  }
}

/** `expect: { screenshot: name, target?, mask?, tolerance?, fullPage?, figma? }`: a visual check. */
function parseScreenshotCheck(v: Record<string, unknown>, at: (string | number)[]): WebAction {
  requireKeys(v, ['screenshot', 'target', 'mask', 'tolerance', 'fullPage', 'figma'], at);
  const name = v['screenshot'];
  // A name with ${...} is checked once it is filled in, when the step runs.
  if (typeof name !== 'string' || (!name.includes('${') && !SCREENSHOT_NAME.test(name))) {
    throw new WebActionError('screenshot needs a name of letters, digits, "-" and "_", such as checkout-summary; it names the baseline file', [...at, 'screenshot']);
  }
  const out: Extract<WebAction, { type: 'expectScreenshot' }> = { type: 'expectScreenshot', name, mask: [], tolerance: 0, fullPage: false };
  if (v['target'] !== undefined) out.target = parseTarget(v['target'], [...at, 'target']);
  if (v['mask'] !== undefined) {
    const mask = Array.isArray(v['mask']) ? v['mask'] : [v['mask']];
    out.mask = mask.map((t, i) => parseTarget(t, [...at, 'mask', i]));
  }
  if (v['tolerance'] !== undefined) {
    const t = v['tolerance'];
    if (typeof t !== 'number' || !(t >= 0 && t <= 1)) {
      throw new WebActionError('"tolerance" is the share of pixels that may differ, from 0 to 1, such as 0.01 for 1%', [...at, 'tolerance']);
    }
    out.tolerance = t;
  }
  if (v['fullPage'] !== undefined) {
    if (typeof v['fullPage'] !== 'boolean') throw new WebActionError('"fullPage" must be true or false', [...at, 'fullPage']);
    if (out.target) throw new WebActionError('"fullPage" is for the whole page; leave it out with a target', [...at, 'fullPage']);
    out.fullPage = v['fullPage'];
  }
  if (v['figma'] !== undefined) out.figma = parseFigmaCheck(v['figma'], [...at, 'figma']);
  return out;
}

/** `figma: { frame: <link to a frame>, token: "${secrets.figma_token}" }`. The token is never written in the flow. */
function parseFigmaCheck(raw: unknown, at: (string | number)[]): { frame: string; token: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WebActionError('figma needs { frame: <link to a Figma frame>, token: "${secrets.figma_token}" }', at);
  }
  const v = raw as Record<string, unknown>;
  requireKeys(v, ['frame', 'token'], at);
  const frame = v['frame'];
  if (typeof frame !== 'string' || !frame.trim()) throw new WebActionError('"frame" is the link to a Figma frame (right-click it in Figma, Copy link to selection)', [...at, 'frame']);
  if (!frame.includes('${')) {
    const link = figmaFrameLink(frame);
    if (typeof link === 'string') throw new WebActionError(link, [...at, 'frame']);
  }
  const token = v['token'];
  // Validation also requires a secret reference here (FIGMA_TOKEN_REFERENCE); at run time it holds the value.
  if (typeof token !== 'string' || !token.trim()) {
    throw new WebActionError('"token" names the secret holding a Figma token, such as "${secrets.figma_token}"', [...at, 'token']);
  }
  return { frame, token };
}

/** Readable form of a target for logs and messages: button "Log in", label "Username", css .row. */
export function describeTarget(t: Target): string {
  if (typeof t === 'string') return t;
  const q = (s: string): string => JSON.stringify(s);
  let s = '';
  if (t.role) s = t.name !== undefined ? `${t.role} ${q(t.name)}` : t.role;
  else if (t.label !== undefined) s = `label ${q(t.label)}`;
  else if (t.text !== undefined) s = `text ${q(t.text)}`;
  else if (t.testId !== undefined) s = `test id ${q(t.testId)}`;
  else if (t.placeholder !== undefined) s = `placeholder ${q(t.placeholder)}`;
  else if (t.title !== undefined) s = `title ${q(t.title)}`;
  else if (t.alt !== undefined) s = `image ${q(t.alt)}`;
  else if (t.css !== undefined) s = `css ${t.css}`;
  if (t.nth !== undefined) s += ` #${t.nth + 1}`;
  if (t.within) s += ` in ${describeTarget(t.within)}`;
  return s;
}
