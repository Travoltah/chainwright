/**
 * Reading a mobile screen (ADR 0061 section 4): Appium's page source as a tree of elements, the role and name of each
 * element, and finding a target's elements in it. The same code serves Android (UiAutomator2) and iOS (XCUITest), so
 * targets, healing and the Author share one reading of the screen.
 */
import { describeMobileTarget, type MobileTarget } from '@chainwright/flow-schema';

export type MobilePlatform = 'android' | 'ios';

export interface ScreenNode {
  /** The element's tag: its class on Android (android.widget.Button), its type on iOS (XCUIElementTypeButton). */
  tag: string;
  attributes: Record<string, string>;
  children: ScreenNode[];
  parent?: ScreenNode;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[e.toLowerCase()] ?? whole;
  });

/**
 * Parses a page source. It reads elements and attributes only (text between tags, comments and the XML declaration
 * are skipped), which is all Appium's page sources hold. Throws on a document that is not well formed.
 */
export function parseScreen(xml: string): ScreenNode {
  const root: ScreenNode = { tag: '#document', attributes: {}, children: [] };
  const stack: ScreenNode[] = [root];
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>/g;
  const attr = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of xml.matchAll(tag)) {
    if (m[2] === undefined) continue; // comment, declaration or doctype
    const [, closing, name, attrs, selfClosing] = m;
    if (closing) {
      const open = stack.pop();
      if (!open || open.tag !== name || stack.length === 0) throw new Error(`The page source is not well formed: </${name}> does not close an open element`);
      continue;
    }
    const parent = stack[stack.length - 1] as ScreenNode;
    const node: ScreenNode = { tag: name as string, attributes: {}, children: [], parent };
    for (const a of (attrs ?? '').matchAll(attr)) node.attributes[a[1] as string] = decode(a[2] ?? a[3] ?? '');
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1) throw new Error(`The page source is not well formed: <${stack[stack.length - 1]?.tag}> is never closed`);
  const top = root.children[0];
  if (!top) throw new Error('The page source has no elements');
  return root;
}

/** Every node under `node`, in document order (not `node` itself). */
export function* walk(node: ScreenNode): Generator<ScreenNode> {
  for (const child of node.children) {
    yield child;
    yield* walk(child);
  }
}

const ANDROID_ROLES: [RegExp, string][] = [
  [/(^|\.)(Button|ImageButton|FloatingActionButton|MaterialButton)$/, 'button'],
  [/(^|\.)(EditText|AutoCompleteTextView|TextInputEditText|SearchView)$/, 'textbox'],
  [/(^|\.)(CheckBox|CheckedTextView)$/, 'checkbox'],
  [/(^|\.)(Switch|SwitchCompat|ToggleButton|SwitchMaterial)$/, 'switch'],
  [/(^|\.)RadioButton$/, 'radio'],
  [/(^|\.)ImageView$/, 'image'],
  [/(^|\.)TextView$/, 'text'],
];
const IOS_ROLES: Record<string, string> = {
  XCUIElementTypeButton: 'button',
  XCUIElementTypeTextField: 'textbox',
  XCUIElementTypeSecureTextField: 'textbox',
  XCUIElementTypeSearchField: 'textbox',
  XCUIElementTypeTextView: 'textbox',
  XCUIElementTypeSwitch: 'switch',
  XCUIElementTypeImage: 'image',
  XCUIElementTypeStaticText: 'text',
  XCUIElementTypeLink: 'link',
};

/** The element's role from its class (ADR 0061 section 4), or undefined when it has none of the mobile roles. */
export function roleOf(node: ScreenNode, platform: MobilePlatform): string | undefined {
  if (platform === 'ios') return IOS_ROLES[node.attributes['type'] ?? node.tag];
  const cls = node.attributes['class'] ?? node.tag;
  return ANDROID_ROLES.find(([pattern]) => pattern.test(cls))?.[1];
}

const norm = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** The accessibility label: content-desc on Android, label on iOS. */
export const labelOf = (node: ScreenNode, platform: MobilePlatform): string => norm(platform === 'ios' ? node.attributes['label'] : node.attributes['content-desc']);
/** The visible text: text on Android, value (else label) on iOS. */
export const textOf = (node: ScreenNode, platform: MobilePlatform): string =>
  norm(platform === 'ios' ? (node.attributes['value'] ?? node.attributes['label']) : node.attributes['text']);
const hintOf = (node: ScreenNode, platform: MobilePlatform): string => norm(platform === 'ios' ? node.attributes['placeholderValue'] : node.attributes['hint']);
/** The name people know an element by: its accessibility label, else its text, else its hint. */
export const nameOf = (node: ScreenNode, platform: MobilePlatform): string => labelOf(node, platform) || textOf(node, platform) || hintOf(node, platform);

function testIdMatches(node: ScreenNode, platform: MobilePlatform, wanted: string): boolean {
  if (platform === 'ios') return node.attributes['name'] === wanted;
  const id = node.attributes['resource-id'] ?? '';
  return id === wanted || id.endsWith(`:id/${wanted}`);
}

/** False for elements the platform says are not shown. */
export function isShown(node: ScreenNode, platform: MobilePlatform): boolean {
  const flag = platform === 'ios' ? node.attributes['visible'] : node.attributes['displayed'];
  return flag !== 'false';
}

/** True when the element can be used: Android and iOS both say enabled. */
export const isEnabled = (node: ScreenNode): boolean => node.attributes['enabled'] !== 'false';

const matchesText = (actual: string, wanted: string, exact: boolean | undefined): boolean =>
  exact ? actual === norm(wanted) : actual.toLowerCase().includes(norm(wanted).toLowerCase());

/** The absolute XPath of a node, such as /hierarchy/android.widget.FrameLayout[1]/android.widget.Button[2]. */
export function absoluteXPath(node: ScreenNode): string {
  const parts: string[] = [];
  for (let n: ScreenNode | undefined = node; n?.parent; n = n.parent) {
    const same = n.parent.children.filter((c) => c.tag === n!.tag);
    // The document's top element appears once and takes no position.
    parts.unshift(n.parent.parent ? `${n.tag}[${same.indexOf(n) + 1}]` : n.tag);
  }
  return `/${parts.join('/')}`;
}

/**
 * A small XPath subset for the `xpath` fallback: absolute or `//` paths of tags (or `*`) with `[@attr="value"]`,
 * `[contains(@attr, "value")]` and `[n]` conditions. Full XPath is not needed against page sources this small.
 */
function xpathNodes(root: ScreenNode, expression: string): ScreenNode[] {
  const steps = expression.trim().match(/\/\/?[^/[]+(?:\[[^\]]*\])*/g);
  if (!steps || steps.join('') !== expression.trim()) {
    throw new Error(`Cannot read the xpath "${expression}". Use paths such as //android.widget.Button[@text="Pay"] or //*[contains(@content-desc, "Pay")]`);
  }
  let current: ScreenNode[] = [root];
  for (const step of steps) {
    const deep = step.startsWith('//');
    const m = /^\/\/?([^/[]+)((?:\[[^\]]*\])*)$/.exec(step);
    const name = m?.[1] ?? '';
    const conditions = [...(m?.[2] ?? '').matchAll(/\[([^\]]*)\]/g)].map((c) => (c[1] ?? '').trim());
    const next: ScreenNode[] = [];
    for (const from of current) {
      let found = (deep ? [...walk(from)] : from.children).filter((n) => name === '*' || n.tag === name);
      for (const cond of conditions) {
        const position = /^(\d+)$/.exec(cond);
        if (position) {
          found = found.filter((n) => {
            const siblings = (n.parent?.children ?? []).filter((c) => name === '*' || c.tag === n.tag);
            return siblings.indexOf(n) + 1 === Number(position[1]);
          });
          continue;
        }
        const equals = /^@([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')$/.exec(cond);
        const contains = /^contains\(\s*@([\w.:-]+)\s*,\s*(?:"([^"]*)"|'([^']*)')\s*\)$/.exec(cond);
        if (equals) found = found.filter((n) => n.attributes[equals[1] as string] === (equals[2] ?? equals[3]));
        else if (contains) found = found.filter((n) => (n.attributes[contains[1] as string] ?? '').includes(contains[2] ?? contains[3] ?? ''));
        else throw new Error(`Cannot read the condition [${cond}] in the xpath "${expression}". Use [@attr="value"], [contains(@attr, "value")] or a position such as [2]`);
      }
      next.push(...found);
    }
    current = [...new Set(next)];
  }
  return current;
}

/** Every shown element the target names, in screen order; `within` and `nth` are applied. */
export function findAll(root: ScreenNode, target: MobileTarget, platform: MobilePlatform): ScreenNode[] {
  let scope: ScreenNode = root;
  if (target.within) scope = findOne(root, target.within, platform);
  let found: ScreenNode[];
  if (target.xpath !== undefined) {
    found = xpathNodes(scope, target.xpath);
  } else {
    found = [...walk(scope)].filter((n) => {
      if (target.role !== undefined) {
        return roleOf(n, platform) === target.role && (target.name === undefined || matchesText(nameOf(n, platform), target.name, target.exact));
      }
      if (target.label !== undefined) return matchesText(labelOf(n, platform), target.label, target.exact);
      if (target.text !== undefined) return matchesText(textOf(n, platform), target.text, target.exact);
      if (target.placeholder !== undefined) return matchesText(hintOf(n, platform), target.placeholder, target.exact);
      if (target.testId !== undefined) return testIdMatches(n, platform, target.testId);
      return false;
    });
  }
  found = found.filter((n) => isShown(n, platform));
  // A text match inside an element that also matches (a button and its own label) counts once: the outer one.
  if (target.text !== undefined || target.label !== undefined) found = found.filter((n) => !found.some((o) => o !== n && isAncestor(o, n) && sameWords(o, n, platform)));
  if (target.nth !== undefined) {
    const picked = found[target.nth];
    return picked ? [picked] : [];
  }
  return found;
}

function isAncestor(a: ScreenNode, b: ScreenNode): boolean {
  for (let n = b.parent; n; n = n.parent) if (n === a) return true;
  return false;
}
const sameWords = (a: ScreenNode, b: ScreenNode, platform: MobilePlatform): boolean => nameOf(a, platform) === nameOf(b, platform);

/** A target that is not on the screen, or is on it more than once. */
export class TargetProblem extends Error {
  constructor(
    message: string,
    readonly found: number,
  ) {
    super(message);
  }
}

/** The one element the target names; TargetProblem when there is none or there are several. */
export function findOne(root: ScreenNode, target: MobileTarget, platform: MobilePlatform): ScreenNode {
  const found = findAll(root, target, platform);
  if (found.length === 1) return found[0] as ScreenNode;
  if (found.length === 0) throw new TargetProblem(`Could not find ${describeMobileTarget(target)} on the screen`, 0);
  throw new TargetProblem(`${describeMobileTarget(target)} matches ${found.length} elements. Add nth: 0 or within: to pick one`, found.length);
}

/** The texts a person sees on the screen, in order, without repeats next to each other. */
export function screenTexts(root: ScreenNode, platform: MobilePlatform): string[] {
  const out: string[] = [];
  for (const n of walk(root)) {
    if (!isShown(n, platform)) continue;
    const t = textOf(n, platform) || labelOf(n, platform);
    if (t && out[out.length - 1] !== t) out.push(t);
  }
  return out;
}

/** The app in front: the package of the first element (Android), or the application's bundle or name (iOS). */
export function appOf(root: ScreenNode, platform: MobilePlatform): string | undefined {
  for (const n of walk(root)) {
    const app = platform === 'ios' ? (n.tag === 'XCUIElementTypeApplication' ? n.attributes['bundleId'] ?? n.attributes['name'] : undefined) : n.attributes['package'];
    if (app) return app;
  }
  return undefined;
}

/** The element's centre in screen pixels, from Android's bounds="[x1,y1][x2,y2]" or iOS's x, y, width and height. */
export function centreOf(node: ScreenNode): { x: number; y: number } | undefined {
  const b = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(node.attributes['bounds'] ?? '');
  if (b) return { x: Math.round((Number(b[1]) + Number(b[3])) / 2), y: Math.round((Number(b[2]) + Number(b[4])) / 2) };
  const { x, y, width, height } = node.attributes;
  if ([x, y, width, height].every((v) => v !== undefined && v !== '' && !Number.isNaN(Number(v)))) {
    return { x: Math.round(Number(x) + Number(width) / 2), y: Math.round(Number(y) + Number(height) / 2) };
  }
  return undefined;
}
