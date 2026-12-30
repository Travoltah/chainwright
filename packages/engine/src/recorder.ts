/**
 * The web recorder (build plan 17.1, ADR 0060): a script in every page of a browser context turns a person's clicks,
 * typing, key presses and choices into web actions with people-style targets, the same forms a person would write
 * (label, placeholder, role and name), checked to find only that element the way the engine's locators match. The
 * Node side merges typing into one `fill`, replaces typed values that look like secrets with `${secrets.name}`, and
 * writes the actions as flow YAML.
 */
import type { Browser, BrowserContext, Page } from 'playwright-core';
import type { RecordedAction, TargetObject } from '@chainwright/flow-schema';
export { actionsYaml } from '@chainwright/flow-schema';
import { EngineError } from './errors.js';
import type { WebConfig } from './adapters/web.js';

/** What the page reports. `field` describes the element typed into, for spotting secrets; it never holds values. */
export interface RecordedEvent {
  kind: 'click' | 'fill' | 'press' | 'check' | 'uncheck' | 'select';
  target: TargetObject;
  value?: string;
  key?: string;
  option?: string;
  field?: { type: string; hint: string; names?: string; autocomplete: string };
}


export interface Recording {
  actions: RecordedAction[];
  /** Secret names used for typed values that looked like secrets, in order. */
  secrets: string[];
}

const BINDING = '__cwRecord';

/**
 * Runs in the page. Plain JavaScript in a string, so it does not depend on how this package is compiled. Targets
 * follow the engine's locators (`locate` in adapters/web.ts): names match as case-insensitive substrings, so a target
 * is kept only when no other element of the same kind matches it.
 */
export const RECORDER_SCRIPT = String.raw`(() => {
  if (window.__cwRecorderInstalled) return;
  window.__cwRecorderInstalled = true;
  const send = (ev) => { try { window.${BINDING}(ev); } catch (e) {} };
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const hidden = (el) => {
    if (!el.isConnected) return true;
    if (el.closest('[aria-hidden="true"],[hidden]')) return true;
    const st = getComputedStyle(el);
    return st.visibility === 'hidden' || st.display === 'none' || el.getClientRects().length === 0;
  };
  const NAMED_FROM_CONTENT = ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch', 'heading', 'cell', 'columnheader', 'rowheader', 'treeitem', 'tooltip'];
  const inputType = (el) => (el.getAttribute('type') || 'text').toLowerCase();
  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.trim().split(/\s+/)[0];
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'button') return 'button';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'option') return 'option';
    if (tag === 'summary') return 'button';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return el.getAttribute('alt') === '' ? null : 'img';
    if (tag === 'input') {
      const t = inputType(el);
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      if (t === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
      if (['text', 'email', 'tel', 'url'].includes(t)) return el.hasAttribute('list') ? 'combobox' : 'textbox';
      return null;
    }
    if (el.isContentEditable && el.parentElement && !el.parentElement.isContentEditable) return 'textbox';
    return null;
  };
  const textOf = (node, skip) => {
    let out = '';
    for (const c of node.childNodes) {
      if (c === skip) continue;
      if (c.nodeType === 3) out += c.textContent;
      else if (c.nodeType === 1) {
        if (c.getAttribute('aria-hidden') === 'true') continue;
        const st = getComputedStyle(c);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (c.tagName === 'IMG') out += ' ' + (c.getAttribute('alt') || '') + ' ';
        else if (c.tagName === 'INPUT' || c.tagName === 'SELECT' || c.tagName === 'TEXTAREA') continue;
        else out += ' ' + textOf(c, skip) + ' ';
      }
    }
    return out;
  };
  const byIds = (ids) => norm(ids.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? textOf(n) : ''; }).join(' '));
  const isControl = (el) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName);
  /** The label a person sees for a field: aria-labelledby, aria-label, or its label elements. */
  const labelOf = (el) => {
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = byIds(by); if (t) return t; }
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    if (el.labels && el.labels.length) return norm(Array.from(el.labels).map((l) => textOf(l, el)).join(' '));
    return '';
  };
  const nameOf = (el) => {
    const label = labelOf(el);
    if (label) return label;
    if (isControl(el)) {
      const t = inputType(el);
      if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(t)) return norm(el.value || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : ''));
      if (el.tagName === 'INPUT' && t === 'image') return norm(el.getAttribute('alt'));
      return norm(el.getAttribute('title')) || norm(el.getAttribute('placeholder'));
    }
    if (el.tagName === 'IMG') return norm(el.getAttribute('alt'));
    if (NAMED_FROM_CONTENT.includes(roleOf(el))) { const t = norm(textOf(el)); if (t) return t; }
    return norm(el.getAttribute('title'));
  };
  const lower = (s) => s.toLowerCase();
  const all = (selector) => Array.from(document.querySelectorAll(selector)).filter((e) => !hidden(e));
  const CANDIDATES = 'a,area,button,input,select,textarea,option,summary,img,h1,h2,h3,h4,h5,h6,[role],[contenteditable]';
  const withRole = (role) => all(CANDIDATES).filter((e) => roleOf(e) === role);
  const short = (s) => {
    if (s.length <= 60) return s;
    const cut = s.slice(0, 60);
    const space = cut.lastIndexOf(' ');
    return space > 30 ? cut.slice(0, space) : cut;
  };
  const only = (list, el) => list.length === 1 && list[0] === el;
  const targetFor = (el) => {
    const role = roleOf(el);
    const name = nameOf(el);
    const field = isControl(el) && !['button', 'submit', 'reset', 'image'].includes(inputType(el));
    if (field) {
      const label = labelOf(el);
      if (label) {
        const s = short(label);
        if (only(all('input,select,textarea,[aria-label],[aria-labelledby]').filter((e) => isControl(e) && lower(labelOf(e)).includes(lower(s))), el)) return { label: s };
      }
      const ph = norm(el.getAttribute('placeholder'));
      if (ph && !label && only(all('[placeholder]').filter((e) => lower(norm(e.getAttribute('placeholder'))).includes(lower(ph))), el)) return { placeholder: ph };
    }
    if (role && name) {
      const s = short(name);
      const same = withRole(role);
      if (only(same.filter((e) => lower(nameOf(e)).includes(lower(s))), el)) return { role, name: s };
      if (only(same.filter((e) => nameOf(e) === name), el)) return { role, name, exact: true };
    }
    const testId = el.getAttribute('data-testid');
    if (testId && only(all('[data-testid]').filter((e) => e.getAttribute('data-testid') === testId), el)) return { testId };
    if (role) {
      const same = name ? withRole(role).filter((e) => nameOf(e) === name) : withRole(role);
      const nth = Math.max(0, same.indexOf(el));
      return name ? { role, name, exact: true, nth } : { role, nth };
    }
    const label = labelOf(el);
    if (label) {
      const same = all('input,select,textarea').filter((e) => labelOf(e) === label);
      return same.length > 1 ? { label, exact: true, nth: Math.max(0, same.indexOf(el)) } : { label };
    }
    const text = norm(textOf(el));
    if (text) return { text: short(text) };
    const path = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.body; n = n.parentElement) {
      const parent = n.parentElement;
      const index = parent ? Array.from(parent.children).filter((c) => c.tagName === n.tagName).indexOf(n) + 1 : 1;
      path.unshift(n.tagName.toLowerCase() + ':nth-of-type(' + index + ')');
    }
    return { css: 'body > ' + path.join(' > ') };
  };
  /** The element a click means: the nearest button, link, control or element with a role. */
  const actionable = (start) => {
    for (let n = start; n && n.nodeType === 1; n = n.parentElement) {
      if (n.matches('a[href],button,input,select,textarea,summary,label,[role],[contenteditable="true"],[contenteditable=""],[onclick],[tabindex]')) return n;
    }
    return start;
  };
  const typable = (el) => (el.tagName === 'INPUT' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'range', 'color', 'file'].includes(inputType(el))) || el.tagName === 'TEXTAREA' || el.isContentEditable;
  const fieldInfo = (el) => ({
    type: el.tagName === 'INPUT' ? inputType(el) : el.tagName.toLowerCase(),
    hint: labelOf(el) || el.getAttribute('name') || el.getAttribute('id') || el.getAttribute('placeholder') || '',
    names: [el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder')].filter(Boolean).join(' '),
    autocomplete: el.getAttribute('autocomplete') || '',
  });
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || e.button !== 0) return;
    const el = actionable(e.target);
    // Focusing a field, and labels and boxes that change a control, are recorded by what follows.
    if (el.tagName === 'SELECT' || el.tagName === 'OPTION' || typable(el)) return;
    if (el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(inputType(el))) return;
    if (el.tagName === 'LABEL' && el.control) return;
    send({ kind: 'click', target: targetFor(el) });
  }, true);
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!e.isTrusted || !el || !typable(el)) return;
    send({ kind: 'fill', target: targetFor(el), value: el.isContentEditable ? el.innerText : el.value, field: fieldInfo(el) });
  }, true);
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!el) return;
    // A choice in a dropdown arrives as a scripted change in some browsers and drivers, so it is not required to be trusted.
    if (el.tagName === 'SELECT') {
      const chosen = el.selectedOptions && el.selectedOptions[0];
      if (chosen) send({ kind: 'select', target: targetFor(el), option: norm(chosen.label || chosen.textContent) });
    } else if (e.isTrusted && el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(inputType(el))) {
      send({ kind: el.checked ? 'check' : 'uncheck', target: targetFor(el) });
    }
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!e.isTrusted || !['Enter', 'Escape'].includes(e.key) || e.isComposing) return;
    const el = e.target && e.target.nodeType === 1 ? e.target : document.activeElement;
    if (!el || el === document.body) send({ kind: 'press', key: e.key, target: null });
    else send({ kind: 'press', key: e.key, target: targetFor(el) });
  }, true);
})();`;

/** Collects what a person does in a browser context. Attach it before the first page opens. */
export class Recorder {
  readonly events: RecordedEvent[] = [];
  private listeners: ((e: RecordedEvent) => void)[] = [];

  private constructor() {}

  static async attach(context: BrowserContext): Promise<Recorder> {
    const recorder = new Recorder();
    await context.exposeBinding(BINDING, (_source, event: RecordedEvent) => recorder.add(event));
    await context.addInitScript({ content: RECORDER_SCRIPT });
    return recorder;
  }

  /** Called with each event as it arrives, for showing progress. */
  onEvent(listener: (e: RecordedEvent) => void): void {
    this.listeners.push(listener);
  }

  private add(event: RecordedEvent): void {
    if (!event || typeof event.kind !== 'string') return;
    this.events.push(event);
    for (const l of this.listeners) l(event);
  }

  /** The recording as flow actions, starting with `goto` the start address (relative to `baseUrl` when under it). */
  recording(start: { url: string; baseUrl?: string }): Recording {
    return toRecording(this.events, start);
  }
}

const SECRET_HINT = /pass(word|code|phrase)?|\bpin\b|secret|token|api[ _-]?key|\botp\b|one[ -]?time|cvv|cvc|security code/i;
const SECRET_VALUE = /^(?:(?:sk|pk|rk)[-_](?:live|test)[-_]\S+|gh[pousr]_\w{20,}|xox[abprs]-\S+|AKIA[0-9A-Z]{16}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)$/;

/** True when a typed value should be a secret: a password field, a field named like one, or a value shaped like a key. */
export function looksSecret(value: string, field?: RecordedEvent['field']): boolean {
  if (!value) return false;
  if (field?.type === 'password') return true;
  if (/password|one-time-code|cc-number|cc-csc/.test(field?.autocomplete ?? '')) return true;
  if (field && (SECRET_HINT.test(field.hint) || SECRET_HINT.test(field.names ?? ''))) return true;
  return SECRET_VALUE.test(value.trim());
}

/** A secret name from a field's label: "API token" -> api_token, "Password" -> password. */
export function secretName(hint: string, type: string | undefined, taken: ReadonlySet<string>): string {
  const words = (hint.match(/[A-Za-z0-9]+/g) ?? []).slice(0, 4).map((w) => w.toLowerCase());
  let base = words.join('_') || (type === 'password' ? 'password' : 'secret');
  if (/^\d/.test(base)) base = `secret_${base}`;
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
  return name;
}

/** Turns events into actions: typing in one field becomes one fill, and secret-looking values become references. */
export function toRecording(events: readonly RecordedEvent[], start: { url: string; baseUrl?: string }): Recording {
  const actions: RecordedAction[] = [];
  const secrets: string[] = [];
  /** The secret name given to each field, by its target, so retyping reuses it. */
  const secretFor = new Map<string, string>();
  let url = start.url;
  if (start.baseUrl) {
    const base = start.baseUrl.replace(/\/+$/, '');
    if (url === base) url = '/';
    else if (url.startsWith(`${base}/`)) url = url.slice(base.length);
  }
  actions.push({ goto: url });
  let lastFill: { key: string; action: Record<string, unknown> } | undefined;
  for (const e of events) {
    const key = JSON.stringify(e.target ?? null);
    if (e.kind === 'fill') {
      let value = e.value ?? '';
      if (looksSecret(value, e.field) || secretFor.has(key)) {
        let name = secretFor.get(key);
        if (!name) {
          name = secretName(e.field?.hint ?? '', e.field?.type, new Set(secrets));
          secretFor.set(key, name);
          secrets.push(name);
        }
        value = `\${secrets.${name}}`;
      }
      if (lastFill && lastFill.key === key && actions[actions.length - 1] === lastFill.action) {
        (lastFill.action['fill'] as { value: string }).value = value;
        continue;
      }
      const action = { fill: { target: e.target, value } };
      actions.push(action);
      lastFill = { key, action };
      continue;
    }
    lastFill = undefined;
    if (e.kind === 'click') actions.push({ click: e.target });
    else if (e.kind === 'check') actions.push({ check: e.target });
    else if (e.kind === 'uncheck') actions.push({ uncheck: e.target });
    else if (e.kind === 'select') actions.push({ select: { target: e.target, option: e.option ?? '' } });
    else if (e.kind === 'press') actions.push({ press: e.target ? { key: e.key, target: e.target } : { key: e.key } });
  }
  return { actions, secrets };
}

async function launchFor(web: WebConfig, headless: boolean): Promise<Browser> {
  let pw: typeof import('playwright-core');
  try {
    pw = await import('playwright-core');
  } catch {
    throw new EngineError('Recording needs the playwright-core package. Run: npm install');
  }
  try {
    return await pw[web.browser].launch({ headless, ...(web.channel ? { channel: web.channel } : {}) });
  } catch (e) {
    const msg = (e as Error).message ?? '';
    if (/Executable doesn't exist|is not found at|not installed/i.test(msg)) {
      throw new EngineError(
        web.channel
          ? `The installed ${web.channel} browser was not found on this machine`
          : `The ${web.browser} browser is not installed. Run: npx playwright-core install ${web.browser === 'chromium' ? 'chromium' : web.browser}, or set web.channel: msedge (or chrome) to use an installed browser`,
      );
    }
    throw new EngineError(`Could not start the ${web.channel ?? web.browser} browser: ${msg.split('\n')[0]}`);
  }
}

async function contextFor(browser: Browser, web: WebConfig): Promise<BrowserContext> {
  return browser.newContext({
    viewport: web.viewport,
    ignoreHTTPSErrors: web.ignoreHttpsErrors,
    ...(web.baseUrl ? { baseURL: web.baseUrl } : {}),
    ...(web.locale ? { locale: web.locale } : {}),
  });
}

/** The full start address, for the recording's first `goto`. */
function startAddress(url: string, web: WebConfig): string {
  return url.startsWith('/') && web.baseUrl ? `${web.baseUrl.replace(/\/+$/, '')}${url}` : url;
}

/**
 * Opens a browser that a person uses, records what they do, and returns the recording when they close the window
 * (or when `until` settles). `headless` is for tests, with `drive` acting as the person.
 */
export async function recordInBrowser(options: {
  url: string;
  web: WebConfig;
  headless?: boolean;
  until?: Promise<unknown>;
  drive?: (page: Page) => Promise<void>;
  onEvent?: (e: RecordedEvent) => void;
}): Promise<Recording> {
  const { web } = options;
  const browser = await launchFor(web, options.headless ?? false);
  try {
    const context = await contextFor(browser, web);
    const recorder = await Recorder.attach(context);
    if (options.onEvent) recorder.onEvent(options.onEvent);
    const page = await context.newPage();
    await page.goto(options.url);
    const closed = new Promise<void>((resolve) => {
      page.once('close', () => resolve());
      browser.once('disconnected', () => resolve());
    });
    if (options.drive) await options.drive(page);
    await Promise.race([closed, ...(options.until ? [options.until] : []), ...(options.drive ? [Promise.resolve()] : [])]);
    // Events sent just before the window closed are delivered before the browser goes.
    await new Promise((r) => setTimeout(r, 100));
    return recorder.recording({ url: startAddress(options.url, web), ...(web.baseUrl ? { baseUrl: web.baseUrl } : {}) });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** A picture of the page, for showing a recording somewhere else: JPEG, base64, and its size in CSS pixels. */
export interface RecordingFrame {
  image: string;
  width: number;
  height: number;
}

/** Keys a remote person may press. Typing text goes through `type`. */
export const RECORDING_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space'] as const;
export type RecordingKey = (typeof RECORDING_KEYS)[number];

/**
 * A recording in a headless browser that someone uses from elsewhere (build plan 17.2, ADR 0060): it sends pictures
 * of the page as it changes, takes clicks, typing, keys and scrolling, and records them like `cw record`. Chromium
 * sends pictures through its screencast; other browsers are pictured twice a second.
 */
export class RecordingSession {
  private frame: RecordingFrame | undefined;
  private frameListeners = new Set<(f: RecordingFrame) => void>();
  private eventListeners = new Set<(e: RecordedEvent) => void>();
  private poll: NodeJS.Timeout | undefined;
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly browser: Browser,
    private readonly page: Page,
    private readonly recorder: Recorder,
    private readonly start: string,
    private readonly web: WebConfig,
  ) {}

  static async open(options: { url: string; web: WebConfig }): Promise<RecordingSession> {
    const { web } = options;
    const browser = await launchFor(web, true);
    try {
      const context = await contextFor(browser, web);
      const recorder = await Recorder.attach(context);
      const page = await context.newPage();
      const session = new RecordingSession(browser, page, recorder, startAddress(options.url, web), web);
      recorder.onEvent((e) => session.eventListeners.forEach((l) => l(e)));
      // A link that opens a new window is followed in the same one, so the person keeps seeing it.
      context.on('page', (opened) => {
        if (opened === page) return;
        void opened.waitForLoadState('domcontentloaded').then(() => page.goto(opened.url())).catch(() => undefined).finally(() => opened.close().catch(() => undefined));
      });
      await page.goto(options.url);
      await session.startPictures();
      return session;
    } catch (e) {
      await browser.close().catch(() => undefined);
      throw e;
    }
  }

  private emit(f: RecordingFrame): void {
    this.frame = f;
    this.frameListeners.forEach((l) => l(f));
  }

  private async startPictures(): Promise<void> {
    const { width, height } = this.web.viewport;
    if (this.web.browser === 'chromium') {
      const cdp = await this.page.context().newCDPSession(this.page);
      cdp.on('Page.screencastFrame', (f) => {
        void cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
        this.emit({ image: f.data, width: Math.round(f.metadata.deviceWidth) || width, height: Math.round(f.metadata.deviceHeight) || height });
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    }
    // The first picture straight away (a still page sends no screencast frames), and later ones for other browsers.
    const picture = async (): Promise<void> => {
      if (this.closing) return;
      const png = await this.page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => undefined);
      if (!png) return;
      const image = png.toString('base64');
      if (image !== this.frame?.image) this.emit({ image, width, height });
    };
    await picture();
    if (this.web.browser !== 'chromium') this.poll = setInterval(() => void picture(), 500);
  }

  /** The latest picture, if there is one. */
  latestFrame(): RecordingFrame | undefined {
    return this.frame;
  }

  /** Pictures as the page changes; returns a function that stops them. */
  onFrame(listener: (f: RecordingFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Recorded events as they happen; returns a function that stops them. */
  onEvent(listener: (e: RecordedEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** The address the page is on now. */
  url(): string {
    return this.page.url();
  }

  async click(x: number, y: number): Promise<void> {
    await this.page.mouse.click(x, y);
  }

  async type(text: string): Promise<void> {
    await this.page.keyboard.type(text);
  }

  async press(key: RecordingKey): Promise<void> {
    await this.page.keyboard.press(key === 'Space' ? ' ' : key);
  }

  async scroll(dy: number): Promise<void> {
    await this.page.mouse.wheel(0, dy);
  }

  /** What has been recorded so far. */
  recording(): Recording {
    return this.recorder.recording({ url: this.start, ...(this.web.baseUrl ? { baseUrl: this.web.baseUrl } : {}) });
  }

  /** Closes the browser. Safe to call more than once. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (this.poll) clearInterval(this.poll);
      this.frameListeners.clear();
      this.eventListeners.clear();
      await this.browser.close().catch(() => undefined);
    })();
    return this.closing;
  }
}
