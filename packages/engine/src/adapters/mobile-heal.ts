/**
 * Fingerprints and healing for mobile elements (build plan 19.5a, ADR 0048 and ADR 0061). A mobile element is
 * described in the same terms as a web element, so the same rules score it (heal.ts): its role and name, its class
 * as the tag, its text, and an allow-list of attributes under the names web uses: the short resource-id as
 * `data-testid`, the hint as `placeholder` and the content description as `aria-label`.
 */
import type { MobileAction, MobileTarget } from '@chainwright/flow-schema';
import type { ElementDescription } from '../heal.js';
import type { ElementFingerprint } from './types.js';
import { FINGERPRINT_TEXT_LIMIT } from './fingerprint.js';
import { appOf, findAll, isShown, labelOf, nameOf, roleOf, textOf, walk, type MobilePlatform, type ScreenNode } from './mobile-screen.js';

/** Mobile actions whose element is fingerprinted and healed. */
export const MOBILE_HEALABLE: ReadonlySet<MobileAction['type']> = new Set(['tap', 'fill', 'read']);

type Box = NonNullable<ElementFingerprint['box']>;

function boundsOf(node: ScreenNode): { x1: number; y1: number; x2: number; y2: number } | undefined {
  const b = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(node.attributes['bounds'] ?? '');
  if (b) return { x1: Number(b[1]), y1: Number(b[2]), x2: Number(b[3]), y2: Number(b[4]) };
  const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((k) => Number(node.attributes[k]));
  if ([x, y, w, h].every((n) => Number.isFinite(n))) return { x1: x as number, y1: y as number, x2: (x as number) + (w as number), y2: (y as number) + (h as number) };
  return undefined;
}

/** The screen's size: the furthest edge of any element. */
function screenSize(root: ScreenNode): { width: number; height: number } | undefined {
  let width = 0;
  let height = 0;
  for (const n of walk(root)) {
    const b = boundsOf(n);
    if (b) {
      width = Math.max(width, b.x2);
      height = Math.max(height, b.y2);
    }
  }
  return width > 0 && height > 0 ? { width, height } : undefined;
}

const clip = (s: string): string | undefined => (s ? s.slice(0, FINGERPRINT_TEXT_LIMIT) : undefined);

/** The short resource-id (`pin` for com.demo.agent:id/pin) on Android, the accessibility identifier on iOS. */
function testIdOf(node: ScreenNode, platform: MobilePlatform): string | undefined {
  if (platform === 'ios') return node.attributes['name'] || undefined;
  const id = node.attributes['resource-id'] ?? '';
  return (id.includes(':id/') ? id.slice(id.indexOf(':id/') + 4) : id) || undefined;
}

/** How an element is described for scoring; `index` is its place among the screen's elements of the same class. */
function describe(node: ScreenNode, root: ScreenNode, platform: MobilePlatform, size: { width: number; height: number } | undefined, index: number): ElementDescription {
  const attributes: Record<string, string> = {};
  const testId = testIdOf(node, platform);
  if (testId) attributes['data-testid'] = testId;
  const hint = platform === 'ios' ? node.attributes['placeholderValue'] : node.attributes['hint'];
  if (hint) attributes['placeholder'] = hint;
  const label = labelOf(node, platform);
  if (label) attributes['aria-label'] = label;
  // The nearest containers that say what they are, by their id or label: up to three.
  const ancestors: string[] = [];
  for (let p = node.parent; p && p !== root && ancestors.length < 3; p = p.parent) {
    const id = testIdOf(p, platform);
    const name = labelOf(p, platform);
    if (id) ancestors.push(`id "${id}"`);
    else if (name) ancestors.push(`"${name}"`);
  }
  const b = boundsOf(node);
  const box: Box | undefined =
    b && size ? { x: b.x1 / size.width, y: b.y1 / size.height, width: (b.x2 - b.x1) / size.width, height: (b.y2 - b.y1) / size.height } : undefined;
  const role = roleOf(node, platform);
  const name = nameOf(node, platform);
  const text = clip(textOf(node, platform));
  return {
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
    tag: node.attributes['class'] ?? node.tag,
    ...(text ? { text } : {}),
    attributes,
    labels: [],
    ancestors,
    ...(box ? { box } : {}),
    index,
    page: { path: appOf(root, platform) ?? '', title: '' },
  };
}

/** The elements of a screen that a target could mean (shown, with a role or a name), with their descriptions. */
export function describeScreen(root: ScreenNode, platform: MobilePlatform): { nodes: ScreenNode[]; elements: ElementDescription[] } {
  const size = screenSize(root);
  const counts = new Map<string, number>();
  const nodes: ScreenNode[] = [];
  const elements: ElementDescription[] = [];
  for (const n of walk(root)) {
    const kind = n.attributes['class'] ?? n.tag;
    const index = counts.get(kind) ?? 0;
    counts.set(kind, index + 1);
    if (!isShown(n, platform) || (!roleOf(n, platform) && !nameOf(n, platform))) continue;
    nodes.push(n);
    elements.push(describe(n, root, platform, size, index));
  }
  return { nodes, elements };
}

/** The fingerprint of the element an action used, read from the screen just before the action. */
export function mobileFingerprint(node: ScreenNode, root: ScreenNode, platform: MobilePlatform, action: number, type: string, target: MobileTarget): ElementFingerprint {
  const kind = node.attributes['class'] ?? node.tag;
  let index = 0;
  for (const n of walk(root)) {
    if (n === node) break;
    if ((n.attributes['class'] ?? n.tag) === kind) index++;
  }
  const { page, ...rest } = describe(node, root, platform, screenSize(root), index);
  return { action, type, target: target as ElementFingerprint['target'], ...rest, page };
}

/**
 * The targets to try for a healed element, most readable first: role and name, the accessibility label, the test
 * id, the hint, then the text. The adapter keeps the first that finds only this element.
 */
export function mobileTargetsFor(e: ElementDescription): MobileTarget[] {
  const out: MobileTarget[] = [];
  if (e.role && e.name) out.push({ role: e.role, name: e.name }, { role: e.role, name: e.name, exact: true });
  const label = e.attributes['aria-label'];
  if (label) out.push({ label }, { label, exact: true });
  const testId = e.attributes['data-testid'];
  if (testId) out.push({ testId });
  const hint = e.attributes['placeholder'];
  if (hint) out.push({ placeholder: hint }, { placeholder: hint, exact: true });
  if (e.text && e.text.length <= 80) out.push({ text: e.text }, { text: e.text, exact: true });
  return out;
}

/** True when the target finds exactly this node on the screen. */
export function findsOnlyNode(root: ScreenNode, target: MobileTarget, node: ScreenNode, platform: MobilePlatform): boolean {
  try {
    const found = findAll(root, target, platform);
    return found.length === 1 && found[0] === node;
  } catch {
    return false;
  }
}

/** One element in a line: its role (or class) and name, then what else finds it, such as `button "Log in" (testId login)`. */
export function outlineLine(e: ElementDescription, node?: ScreenNode): string {
  const q = (s: string): string => JSON.stringify(s);
  const what = e.role ?? e.tag.split('.').pop() ?? e.tag;
  const extra: string[] = [];
  const label = e.attributes['aria-label'];
  const hint = e.attributes['placeholder'];
  const testId = e.attributes['data-testid'];
  if (e.text && e.text !== e.name) extra.push(`text ${q(e.text)}`);
  if (label && label !== e.name) extra.push(`label ${q(label)}`);
  if (hint && hint !== e.name) extra.push(`hint ${q(hint)}`);
  if (testId) extra.push(`testId ${testId}`);
  if (node?.attributes['enabled'] === 'false') extra.push('disabled');
  return `${e.name ? `${what} ${q(e.name)}` : what}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

/** The most elements an outline lists. */
export const OUTLINE_LIMIT = 300;

/**
 * The screen as the Author is shown it (build plan 19.5b): one line per element a target could mean, with its role
 * (or class) and name, then what else finds it: text, accessibility label, hint, test id, and whether it is disabled.
 */
export function outlineScreen(root: ScreenNode, platform: MobilePlatform): string {
  const { nodes, elements } = describeScreen(root, platform);
  const lines = elements.slice(0, OUTLINE_LIMIT).map((e, i) => `- ${outlineLine(e, nodes[i])}`);
  if (elements.length > OUTLINE_LIMIT) lines.push(`(${elements.length - OUTLINE_LIMIT} more elements not shown)`);
  return lines.join('\n');
}
