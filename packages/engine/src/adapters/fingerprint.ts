/**
 * Element fingerprints (ADR 0048): what a passing web action remembers about its element, so a later run can find
 * the element again after the page changes. Collected in the page, before the action, from the element the action's
 * locator resolved to.
 */
import type { Locator } from 'playwright-core';
import type { Target, WebAction } from '@chainwright/flow-schema';
import type { ElementFingerprint } from './types.js';

/** The actions whose element can be healed, so the ones worth a fingerprint. Checks (expect, waitFor) never heal. */
export const HEALABLE_ACTIONS: ReadonlySet<WebAction['type']> = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'press', 'read']);

/** The longest text kept for any part of a fingerprint. */
export const FINGERPRINT_TEXT_LIMIT = 200;

/** What the in-page script returns; the role, name and picture are added from Playwright afterwards. */
interface InPage {
  tag: string;
  role?: string;
  text?: string;
  attributes: Record<string, string>;
  labels: string[];
  ancestors: string[];
  box?: { x: number; y: number; width: number; height: number };
  index: number;
  page: { path: string; title: string };
}

/**
 * Runs inside the page, so it must not use anything from this module's scope: Playwright sends only its source.
 * It reads an allow-list of attributes and never a field's value.
 */
function describeInPage(el: Element, limit: number): InPage {
  const clean = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const allowed = ['id', 'name', 'type', 'data-testid', 'placeholder', 'aria-label', 'title', 'alt', 'href'];
  const attributes: Record<string, string> = {};
  for (const name of allowed) {
    const raw = el.getAttribute(name);
    if (raw === null || raw.trim() === '') continue;
    if (name === 'href') {
      try {
        attributes.href = new URL(raw, document.baseURI).pathname;
      } catch {
        // Not a URL the page could open; leave it out.
      }
      continue;
    }
    attributes[name] = clean(raw);
  }

  const labels: string[] = [];
  const addLabel = (s: string | null | undefined): void => {
    const c = clean(s);
    if (c && !labels.includes(c) && labels.length < 3) labels.push(c);
  };
  const fieldLabels = (el as HTMLInputElement).labels;
  if (fieldLabels) for (const l of Array.from(fieldLabels)) addLabel(l.innerText || l.textContent);
  addLabel(el.closest('fieldset')?.querySelector('legend')?.textContent);
  let heading: Element | undefined;
  for (const h of Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]'))) {
    const where = h.compareDocumentPosition(el);
    if (where & Node.DOCUMENT_POSITION_FOLLOWING && !(where & Node.DOCUMENT_POSITION_CONTAINED_BY)) heading = h;
  }
  addLabel(heading?.textContent);

  const nameOf = (c: Element): string => {
    const label = c.getAttribute('aria-label');
    if (label) return clean(label);
    const by = c.getAttribute('aria-labelledby');
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      if (clean(text)) return clean(text);
    }
    const own = c.querySelector(':scope > legend, :scope > caption, h1, h2, h3, h4, h5, h6');
    return clean(own?.textContent);
  };
  const containers = 'form,dialog,[role=dialog],[role=alertdialog],table,nav,fieldset,section[aria-label],section[aria-labelledby],[role=region],[role=form]';
  const ancestors: string[] = [];
  for (let c = el.parentElement; c && ancestors.length < 3; c = c.parentElement) {
    if (!c.matches(containers)) continue;
    const kind = c.getAttribute('role') ?? c.tagName.toLowerCase();
    const name = nameOf(c);
    ancestors.push(name ? `${kind} "${name}"` : kind);
  }

  const tag = el.tagName.toLowerCase();
  const type = el.getAttribute('type');
  const same = tag === 'input' && type ? `input[type="${CSS.escape(type)}"]` : tag;
  const index = Array.from(document.querySelectorAll(same)).indexOf(el);

  const rect = el.getBoundingClientRect();
  const round = (n: number): number => Math.round(n * 1000) / 1000;
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const box = rect.width > 0 && rect.height > 0 ? { x: round(rect.x / vw), y: round(rect.y / vh), width: round(rect.width / vw), height: round(rect.height / vh) } : undefined;

  const text = clean((el as HTMLElement).innerText ?? el.textContent);
  const role = el.getAttribute('role');
  return {
    tag,
    ...(role ? { role } : {}),
    ...(text ? { text } : {}),
    attributes,
    labels,
    ancestors,
    ...(box ? { box } : {}),
    index: Math.max(0, index),
    page: { path: location.pathname, title: clean(document.title) },
  };
}

/** The role and accessible name from the first line of Playwright's aria snapshot, such as `- button "Log in"`. */
export function roleAndName(snapshot: string): { role?: string; name?: string } {
  const first = snapshot.split('\n')[0] ?? '';
  const m = /^- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?/.exec(first);
  if (!m || m[1] === 'text') return {};
  const name = m[2]?.replace(/\\(.)/g, '$1');
  return { role: m[1] as string, ...(name ? { name } : {}) };
}

/**
 * The fingerprint of the element `loc` resolves to. It waits for the element like the action would, so an element
 * that is missing or matches more than once fails here with Playwright's usual error, which the adapter explains.
 * The role, name and picture are best effort: without them the fingerprint is still kept.
 */
export async function fingerprintOf(loc: Locator, action: number, type: WebAction['type'], target: Target): Promise<ElementFingerprint> {
  const inPage = await loc.evaluate(describeInPage, FINGERPRINT_TEXT_LIMIT);
  const aria = await loc
    .ariaSnapshot({ timeout: 1_000 })
    .then(roleAndName)
    .catch(() => ({}) as { role?: string; name?: string });
  const picture = inPage.box
    ? await loc
        .screenshot({ type: 'png', timeout: 1_000, animations: 'disabled' })
        .then((png) => png.toString('base64'))
        .catch(() => undefined)
    : undefined;
  const role = aria.role ?? inPage.role;
  return {
    action,
    type,
    target,
    ...(role ? { role } : {}),
    ...(aria.name ? { name: aria.name.slice(0, FINGERPRINT_TEXT_LIMIT) } : {}),
    tag: inPage.tag,
    ...(inPage.text ? { text: inPage.text } : {}),
    attributes: inPage.attributes,
    labels: inPage.labels,
    ancestors: inPage.ancestors,
    ...(inPage.box ? { box: inPage.box } : {}),
    index: inPage.index,
    page: inPage.page,
    ...(picture ? { picture } : {}),
  };
}
