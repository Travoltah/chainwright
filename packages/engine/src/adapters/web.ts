/**
 * The Web channel, driven by Playwright. One browser is shared by every run; each run (each flow run,
 * so each data row) gets its own browser session (cookies, storage, one page), closed when the run ends.
 * Behaviour is documented in docs/guides/web.md.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import {
  DURATION_PATTERN,
  describeTarget,
  parseDuration,
  parseWebAction,
  SCREENSHOT_NAME,
  WebActionError,
  type Step,
  type Target,
  type WebAction,
} from '@chainwright/flow-schema';
import { EngineError, StepError } from '../errors.js';
import { compareImages, decodePng, encodePng, percent, PngError, type Image } from '../visual.js';
import { fetchFigmaFrame } from '../figma.js';
import { meaningPool, rankElements, targetKey, targetsFor, type HealMode, type HealResult } from '../heal.js';
import { describePage, findsOnly, fingerprintOf, HEALABLE_ACTIONS } from './fingerprint.js';
import { ACTION_LOG_TYPE, type AdapterContext, type ChannelAdapter, type ElementFingerprint, type Evidence, type RunEnding, type StepBaselines, type StepOutput, type VisualFailure } from './types.js';

export const WebConfigSchema = z.strictObject({
  browser: z.enum(['chromium', 'firefox', 'webkit']).default('chromium'),
  /** Use a browser already installed on the machine instead of a downloaded one. */
  channel: z.enum(['chrome', 'chrome-beta', 'msedge', 'msedge-beta']).optional(),
  headless: z.boolean().default(true),
  /** Relative goto paths (/login) are resolved against this. */
  baseUrl: z.url('baseUrl must be a full URL such as https://portal.staging.example.com').optional(),
  viewport: z
    .strictObject({
      width: z.number().int().min(320).max(3840),
      height: z.number().int().min(320).max(2160),
    })
    .default({ width: 1280, height: 800 }),
  /** How long each action waits for its element. Never longer than the step's timeout. */
  actionTimeout: z.string().regex(DURATION_PATTERN, 'Use a duration such as 10s').default('10s'),
  /** Pause between browser operations, in milliseconds (useful when watching with --headed). */
  slowMo: z.number().int().min(0).max(5000).default(0),
  ignoreHttpsErrors: z.boolean().default(false),
  locale: z.string().optional(),
  /** every-step: a screenshot after each web step and at failures. on-failure: only at failures. */
  screenshots: z.enum(['every-step', 'on-failure', 'off']).default('every-step'),
  /** A video of each run's browser session (ADR 0037). on-failure keeps it only when the run did not pass. */
  video: z.enum(['off', 'on-failure', 'on']).default('off'),
  /** A Playwright trace of each run's browser session, opened with `npx playwright-core show-trace`. */
  trace: z.enum(['off', 'on-failure', 'on']).default('off'),
  /**
   * When an action's element is missing in a run that keeps fingerprints (ADR 0048): `suggest` names the element it
   * most likely is now, for review, and the step still ends in error; `use` also tries the action on it, and the step
   * passes, healed, with the new target kept for the rest of the flow run; `off` does not look. The run option `heal`
   * wins over it.
   */
  heal: z.enum(['off', 'suggest', 'use']).default('suggest'),
  /** The Figma API root for visual checks against a frame (ADR 0059); for proxies and tests. */
  figmaApiUrl: z.string().url('Use the API root, such as https://api.figma.com').optional(),
});

/** Where the web adapter's run memory keeps healed targets (`heal: use`), by the old target written as JSON. */
const HEALED_TARGETS = 'healedTargets';
type Candidate = NonNullable<HealResult['candidate']>;

/** The longest a heal attempt may take; the step then ends as it would have without one. */
const HEAL_BUDGET_MS = 10_000;

export type WebConfig = z.output<typeof WebConfigSchema>;

let headlessCheck: Promise<boolean> | undefined;

/**
 * True when Playwright's Chromium is installed (`npx playwright-core install chromium chromium-headless-shell`).
 * Server images have only the headless build, which has no public path to check, so without the full browser this
 * starts the headless one once and remembers the answer for the process.
 */
export async function chromiumInstalled(): Promise<boolean> {
  try {
    const { chromium } = await import('playwright-core');
    const { existsSync } = await import('node:fs');
    if (existsSync(chromium.executablePath())) return true;
    headlessCheck ??= chromium
      .launch({ headless: true })
      .then(async (browser) => {
        await browser.close();
        return true;
      })
      .catch(() => false);
    return await headlessCheck;
  } catch {
    return false;
  }
}

/** A picture for a step's evidence. */
const picture = (label: string, png: Buffer): Evidence => ({ kind: 'screenshot', label, content: png.toString('base64'), contentType: 'image/png' });

/**
 * Screenshots until one matches the expected picture, the page stops changing, or the time is up. Without an
 * expected picture it waits for the page to settle and returns the last screenshot.
 */
async function compareUntil(
  shoot: () => Promise<Buffer>,
  expected: Image | undefined,
  tolerance: number,
  timeoutMs: number,
): Promise<{ shot: Buffer; result?: ReturnType<typeof compareImages> }> {
  const deadline = Date.now() + timeoutMs;
  let previous: Buffer | undefined;
  for (;;) {
    const shot = await shoot();
    const result = expected ? compareImages(expected, decodePng(shot), tolerance) : undefined;
    // A page that no longer changes will not come to match: stop waiting.
    if (result?.pass || (previous && previous.equals(shot)) || Date.now() >= deadline) return { shot, ...(result ? { result } : {}) };
    previous = shot;
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Validates the `web:` section of an environment file. */

export function parseWebConfig(raw: unknown): WebConfig {
  const parsed = WebConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `.${first.path.map(String).join('.')}` : '';
    throw new EngineError(`web${where}: ${first?.message ?? 'invalid settings'}`);
  }
  return parsed.data;
}

/** The colour masked areas are painted in, the same in baselines and screenshots. */
const MASK_COLOUR = '#FF00FF';

/** A check inside the page (expect) that did not pass: the step is "failed", not "error". */
class CheckFailed extends Error {
  constructor(
    message: string,
    /** For a visual check: which screenshot, for review. */
    readonly visual?: VisualFailure,
  ) {
    super(message);
  }
}

interface Session {
  context: BrowserContext;
  page: Page;
  /** The temporary folder holding this session's video and trace, when either is recorded. */
  dir?: string;
}

/** A closed session's recordings, kept until the run ends and says whether they are wanted. */
interface Recording {
  dir: string;
  video?: string;
  trace?: string;
}

type Root = Page | Locator;

export function locate(root: Root, t: Target): Locator {
  if (typeof t === 'string') return root.locator(t);
  const base = t.within ? locate(root, t.within) : root;
  const exact = t.exact;
  let loc: Locator;
  if (t.role) {
    loc = base.getByRole(t.role as Parameters<Page['getByRole']>[0], t.name !== undefined ? { name: t.name, exact } : {});
  } else if (t.label !== undefined) loc = base.getByLabel(t.label, { exact });
  else if (t.text !== undefined) loc = base.getByText(t.text, { exact });
  else if (t.testId !== undefined) loc = base.getByTestId(t.testId);
  else if (t.placeholder !== undefined) loc = base.getByPlaceholder(t.placeholder, { exact });
  else if (t.title !== undefined) loc = base.getByTitle(t.title, { exact });
  else if (t.alt !== undefined) loc = base.getByAltText(t.alt, { exact });
  else loc = base.locator(t.css ?? '');
  return t.nth !== undefined ? loc.nth(t.nth) : loc;
}

export function describeAction(a: WebAction): string {
  switch (a.type) {
    case 'goto':
      return `open ${a.url}`;
    case 'fill':
      return `type into ${describeTarget(a.target)}`;
    case 'select':
      return `choose "${a.option}" in ${describeTarget(a.target)}`;
    case 'press':
      return a.target ? `press ${a.key} in ${describeTarget(a.target)}` : `press ${a.key}`;
    case 'waitFor':
      return `wait until ${describeTarget(a.target)} is ${a.state}`;
    case 'expect':
      return `check ${describeTarget(a.target)}`;
    case 'read':
      return `read ${a.name} from ${describeTarget(a.target)}`;
    case 'screenshot':
      return `screenshot "${a.label}"`;
    case 'expectScreenshot':
      return `compare ${a.target ? describeTarget(a.target) : 'the page'} with screenshot "${a.name}"`;
    default:
      return `${a.type} ${describeTarget(a.target)}`;
  }
}

const normalise = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Turns Playwright errors into plain messages. */
function explain(e: unknown, a: WebAction, timeoutMs: number): string {
  const err = e as Error;
  const first = (err.message ?? String(e)).split('\n')[0] ?? '';
  const what = 'target' in a && a.target !== undefined ? describeTarget(a.target) : '';
  const strict = /strict mode violation: .* resolved to (\d+) elements/.exec(err.message ?? '');
  if (strict) return `${what} matches ${strict[1]} elements. Add nth: 0 or within: to pick one`;
  if (err.name === 'TimeoutError') {
    const within = `within ${timeoutMs / 1000} s`;
    const callLog = err.message ?? '';
    if (a.type === 'goto') return `The page did not finish loading ${within}`;
    // Playwright's call log says whether the element was found; the difference matters for fixing the test.
    if (/navigat/i.test(callLog)) return `${what} was used, but the page it opened did not finish loading ${within}`;
    if (/locator resolved to/.test(callLog)) return `Found ${what}, but it was not ready to use (hidden, disabled or still moving) ${within}`;
    return `Could not find ${what} ${within}`;
  }
  if (/net::ERR_|NS_ERROR_|Could not connect/.test(first)) return `Could not open the page: ${first.replace(/^page\.goto: /, '')}`;
  return first.replace(/^(locator|page|elementHandle)\.\w+: /, '');
}

async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<{ pass: boolean; last: T | undefined }> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (ok(last)) return { pass: true, last };
    } catch {
      // The element may not exist yet; keep waiting.
    }
    if (Date.now() >= deadline) return { pass: false, last };
    await new Promise((r) => setTimeout(r, 100));
  }
}

export class WebAdapter implements ChannelAdapter {
  readonly channel = 'web' as const;
  private browser: Promise<Browser> | undefined;
  private readonly sessions = new Map<string, Promise<Session>>();
  /** Recordings of sessions that ended before their run did (after a step timed out), by run. */
  private readonly recordings = new Map<string, Promise<Recording | undefined>[]>();

  constructor(private readonly config: WebConfig) {}

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'web' || !step.actions?.length) throw new EngineError('The Web channel needs actions');
    const actions = step.actions.map((raw, i) => {
      try {
        return parseWebAction(raw);
      } catch (e) {
        throw new EngineError(`Action ${i + 1}: ${e instanceof WebActionError ? e.message : String(e)}`);
      }
    });

    const session = await this.session(ctx.runId);
    const { page } = session;
    // A timed-out step leaves the page in an unknown state; end the session so later steps start clean.
    const onAbort = (): void => {
      this.sessions.delete(ctx.runId);
      this.keep(ctx.runId, this.closeSession(session));
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const actionTimeout = Math.max(100, Math.min(parseDuration(this.config.actionTimeout), ctx.timeoutMs));
    // Page loads may take longer than finding an element, but never longer than the step allows.
    const navigationTimeout = Math.max(actionTimeout, Math.min(ctx.timeoutMs, 30_000));
    page.setDefaultTimeout(actionTimeout);
    page.setDefaultNavigationTimeout(navigationTimeout);

    const values: Record<string, unknown> = {};
    const log: string[] = [];
    const evidence: Evidence[] = [];
    const fingerprints: ElementFingerprint[] = [];
    const transcript = (): Evidence => ({ kind: 'transcript', label: 'Browser actions', content: log.join('\n'), contentType: ACTION_LOG_TYPE });
    const mode: HealMode = ctx.heal ?? this.config.heal;
    // Targets healed earlier in this flow run (`heal: use`), kept in the run's memory so later steps, retries and
    // orchestrator activities use them too. A new run starts without them.
    const healedTargets = (ctx.memory?.[HEALED_TARGETS] ?? {}) as Record<string, Candidate>;
    /** The first heal this step went on with. */
    let stepHeal: HealResult | undefined;

    try {
      for (let i = 0; i < actions.length; i++) {
        const written = actions[i] as WebAction;
        const carried = mode === 'use' && 'target' in written && written.target !== undefined ? healedTargets[JSON.stringify(written.target)] : undefined;
        const a = carried ? ({ ...written, target: carried.target } as WebAction) : written;
        if (carried) stepHeal ??= { action: i, from: (written as { target: Target }).target, candidate: carried, best: [], used: true, carried: true };
        const started = performance.now();
        try {
          // The element's fingerprint is read before the action, which may change the page or remove the element.
          // A healed target is not reviewed yet, so its element does not replace the one the flow file names.
          if (ctx.fingerprints && !carried && HEALABLE_ACTIONS.has(a.type) && 'target' in a && a.target !== undefined) {
            fingerprints.push(await fingerprintOf(locate(page, a.target), i, a.type, a.target));
          }
          const note = await this.perform(page, a, values, evidence, actionTimeout, ctx.baselines);
          const was = carried ? `healed earlier from ${describeTarget((written as { target: Target }).target)}` : '';
          log.push(`✓ ${i + 1}. ${describeAction(a)}${note || was ? ` (${[note, was].filter(Boolean).join('; ')})` : ''} ${Math.round(performance.now() - started)} ms`);
        } catch (e) {
          const message = e instanceof CheckFailed ? e.message : explain(e, a, a.type === 'goto' ? navigationTimeout : actionTimeout);
          log.push(`✗ ${i + 1}. ${describeAction(a)}: ${message}`);
          const shots = this.config.screenshots === 'off' || ctx.signal.aborted ? [] : await this.screenshot(page, 'At failure');
          const missing = !(e instanceof CheckFailed) && message.startsWith('Could not find ');
          const healed = missing && mode !== 'off' ? await this.heal(page, written, i, ctx) : {};
          const candidate = healed.result?.candidate;
          let tried = '';
          if (mode === 'use' && candidate && healed.result && !ctx.signal.aborted) {
            const retry = { ...a, target: candidate.target } as WebAction;
            const again = performance.now();
            try {
              const note = await this.perform(page, retry, values, evidence, actionTimeout, ctx.baselines);
              log.push(`✓ ${i + 1}. ${describeAction(retry)} (healed from ${describeTarget((written as { target: Target }).target)}, match ${candidate.score}${note ? `; ${note}` : ''}) ${Math.round(performance.now() - again)} ms`);
              healedTargets[JSON.stringify((written as { target: Target }).target)] = candidate;
              if (ctx.memory) ctx.memory[HEALED_TARGETS] = healedTargets;
              evidence.push(...shots, ...(healed.evidence ?? []));
              stepHeal ??= { ...healed.result, used: true };
              continue;
            } catch (retryError) {
              tried = `, but trying it failed: ${retryError instanceof CheckFailed ? retryError.message : explain(retryError, retry, actionTimeout)}`;
            }
          }
          const hint = candidate
            ? `. It is probably ${candidate.description} now (match ${candidate.score})${tried}; the proposed fix is kept with this run`
            : '';
          throw new StepError(`Action ${i + 1} (${describeAction(a)}): ${message}${hint}`, {
            failed: e instanceof CheckFailed,
            ...(e instanceof CheckFailed && e.visual ? { visual: e.visual } : {}),
            evidence: [transcript(), ...evidence, ...shots, ...(healed.evidence ?? [])],
            ...(healed.result ? { heal: healed.result } : {}),
          });
        }
      }

      const shots = this.config.screenshots === 'every-step' ? await this.screenshot(page, 'After the step') : [];
      return {
        data: { url: page.url(), title: await page.title(), values },
        text: await page.locator('body').innerText({ timeout: 2_000 }).catch(() => ''),
        evidence: [transcript(), ...evidence, ...shots],
        ...(fingerprints.length > 0 ? { fingerprints } : {}),
        ...(stepHeal ? { heal: stepHeal } : {}),
      };
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  private async perform(page: Page, a: WebAction, values: Record<string, unknown>, evidence: Evidence[], timeoutMs: number, baselines?: StepBaselines): Promise<string | void> {
    switch (a.type) {
      case 'goto': {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(a.url) && !this.config.baseUrl) {
          throw new Error(`"${a.url}" is a relative path. Set web.baseUrl in the environment file, or use a full URL`);
        }
        const res = await page.goto(a.url, { waitUntil: 'load' });
        return res && res.status() >= 400 ? `HTTP ${res.status()}` : undefined;
      }
      case 'click':
        await locate(page, a.target).click();
        return;
      case 'fill':
        await locate(page, a.target).fill(a.value);
        return;
      case 'select':
        await locate(page, a.target).selectOption(a.option);
        return;
      case 'check':
        await locate(page, a.target).check();
        return;
      case 'uncheck':
        await locate(page, a.target).uncheck();
        return;
      case 'press':
        if (a.target) await locate(page, a.target).press(a.key);
        else await page.keyboard.press(a.key);
        return;
      case 'waitFor':
        await locate(page, a.target).waitFor({ state: a.state });
        return;
      case 'read': {
        const loc = locate(page, a.target);
        const value = a.attribute ? await loc.getAttribute(a.attribute) : normalise(await loc.innerText());
        if (value === null) throw new Error(`${describeTarget(a.target)} has no "${a.attribute}" attribute`);
        values[a.name] = value;
        return `${a.name} = ${JSON.stringify(value)}`;
      }
      case 'screenshot':
        evidence.push(...(await this.screenshot(page, a.label)));
        return;
      case 'expect':
        return this.expect(page, a, timeoutMs);
      case 'expectScreenshot':
        return this.expectScreenshot(page, a, evidence, timeoutMs, baselines);
    }
  }

  /**
   * A visual check (build plan 16.1, ADR 0056): screenshots the page or element, with masked areas painted over, and
   * compares it with its baseline. It tries again until it matches, the page stops changing, or the time is up. With
   * a store that writes (`--update-screenshots`), a missing or different baseline is written and the check passes.
   */
  private async expectScreenshot(page: Page, a: Extract<WebAction, { type: 'expectScreenshot' }>, evidence: Evidence[], timeoutMs: number, baselines?: StepBaselines): Promise<string> {
    if (!SCREENSHOT_NAME.test(a.name)) throw new Error(`The screenshot name "${a.name}" may use only letters, digits, "-" and "_"`);
    if (a.figma) return this.expectFigmaFrame(page, a, a.figma, evidence, timeoutMs);
    if (!baselines) {
      throw new Error(`This run keeps no baseline screenshots, so "${a.name}" cannot be compared. Visual checks run with cw run, which keeps baselines next to the flow file`);
    }
    const variant = this.config.channel ?? this.config.browser;
    const options = {
      type: 'png' as const,
      animations: 'disabled' as const,
      caret: 'hide' as const,
      scale: 'css' as const,
      mask: a.mask.map((t) => locate(page, t)),
      maskColor: MASK_COLOUR,
      timeout: timeoutMs,
    };
    const shoot = this.shooter(page, a, timeoutMs);
    const stored = await baselines.get(a.name, variant);
    let baseline: ReturnType<typeof decodePng> | undefined;
    try {
      baseline = stored ? decodePng(stored) : undefined;
    } catch (e) {
      if (!(e instanceof PngError) || !baselines.put) throw new Error(`The baseline for screenshot "${a.name}" could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
    const { shot, result } = await compareUntil(shoot, baseline, a.tolerance, timeoutMs);
    if (result?.pass) {
      return result.differentPixels > 0 ? `matches its baseline: ${percent(result.ratio)} of pixels differ, ${percent(a.tolerance)} allowed` : 'matches its baseline';
    }
    if (baselines.put) {
      const where = await baselines.put(a.name, variant, shot);
      evidence.push(picture(`New baseline: ${a.name}`, shot));
      return `${stored ? 'baseline updated' : 'baseline written'}: ${where}`;
    }
    evidence.push(picture(`Screenshot: ${a.name}`, shot));
    if (!baseline || !result) {
      throw new CheckFailed(`There is no baseline for screenshot "${a.name}" yet. ${baselines.howToApprove ?? 'Look at the screenshot, then save it as the baseline with cw run --update-screenshots'}`, {
        name: a.name,
        variant,
        outcome: 'missing',
        ratio: null,
      });
    }
    evidence.push(picture(`Baseline: ${a.name}`, stored as Buffer));
    if (result.diff) evidence.push(picture(`Difference: ${a.name}`, encodePng(result.diff)));
    const fix = `Look at the difference image (changes in red); if the change is intended, ${baselines.howToUpdate ?? 'update the baseline with cw run --update-screenshots'}`;
    const visual: VisualFailure = { name: a.name, variant, outcome: 'changed', ratio: result.ratio };
    if (result.sizes) throw new CheckFailed(`Screenshot "${a.name}" is ${result.sizes.actual} pixels, but its baseline is ${result.sizes.expected}. ${fix}`, visual);
    throw new CheckFailed(`Screenshot "${a.name}" differs from its baseline: ${percent(result.ratio)} of pixels changed (${result.differentPixels}), ${percent(a.tolerance)} allowed. ${fix}`, visual);
  }

  /** Takes the check's screenshot: the target, or the page, with masked areas painted over and animations stopped. */
  private shooter(page: Page, a: Extract<WebAction, { type: 'expectScreenshot' }>, timeoutMs: number): () => Promise<Buffer> {
    const options = {
      type: 'png' as const,
      animations: 'disabled' as const,
      caret: 'hide' as const,
      scale: 'css' as const,
      mask: a.mask.map((t) => locate(page, t)),
      maskColor: MASK_COLOUR,
      timeout: timeoutMs,
    };
    return async () => (a.target ? locate(page, a.target).screenshot(options) : page.screenshot({ ...options, fullPage: a.fullPage }));
  }

  /**
   * A visual check against a Figma frame (build plan 16.3, ADR 0059): the frame, rendered by Figma at 1x, is the
   * baseline. Nothing is stored and no review opens: when the page differs, the page or the design has to change.
   */
  private async expectFigmaFrame(
    page: Page,
    a: Extract<WebAction, { type: 'expectScreenshot' }>,
    figma: { frame: string; token: string },
    evidence: Evidence[],
    timeoutMs: number,
  ): Promise<string> {
    const frame = await fetchFigmaFrame({
      frame: figma.frame,
      token: figma.token,
      ...(this.config.figmaApiUrl ? { apiUrl: this.config.figmaApiUrl } : {}),
      signal: AbortSignal.timeout(Math.max(timeoutMs, 15_000)),
    });
    let design: ReturnType<typeof decodePng>;
    try {
      design = decodePng(frame.png);
    } catch (e) {
      throw new Error(`The picture Figma rendered for frame ${frame.nodeId} could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
    const { shot, result } = await compareUntil(this.shooter(page, a, timeoutMs), design, a.tolerance, timeoutMs);
    const where = `Figma frame ${frame.nodeId}`;
    if (result?.pass) {
      return result.differentPixels > 0 ? `matches ${where}: ${percent(result.ratio)} of pixels differ, ${percent(a.tolerance)} allowed` : `matches ${where}`;
    }
    evidence.push(picture(`Screenshot: ${a.name}`, shot));
    evidence.push(picture(`Design: ${a.name} (${where})`, frame.png));
    if (result?.diff) evidence.push(picture(`Difference: ${a.name}`, encodePng(result.diff)));
    if (result?.sizes) {
      throw new CheckFailed(
        `Screenshot "${a.name}" is ${result.sizes.actual} pixels, but ${where} is ${result.sizes.expected}. Check a target the size of the frame, or set web.viewport to the frame's size`,
      );
    }
    throw new CheckFailed(
      `Screenshot "${a.name}" differs from ${where}: ${percent(result?.ratio ?? 1)} of pixels changed (${result?.differentPixels ?? 0}), ${percent(a.tolerance)} allowed. Look at the difference image (changes in red), then fix the page or update the design; text drawn by the browser and by Figma rarely match exactly, so a small tolerance or a mask over text helps`,
    );
  }

  /**
   * Looks for the element a missing target most likely means now (ADR 0048): the page's elements are ranked against
   * the fingerprint from the last passing run, and a clear winner gets a readable target that finds only it. Best
   * effort: anything that goes wrong, or takes longer than HEAL_BUDGET_MS, gives no result.
   */
  private async heal(page: Page, a: WebAction, action: number, ctx: AdapterContext): Promise<{ result?: HealResult; evidence?: Evidence[] }> {
    if (!ctx.fingerprintFor || ctx.signal.aborted) return {};
    if (!HEALABLE_ACTIONS.has(a.type) || !('target' in a) || a.target === undefined) return {};
    const from = a.target;
    const lookFor = ctx.fingerprintFor;
    const attempt = async (): Promise<{ result?: HealResult; evidence?: Evidence[] }> => {
      const fp = await lookFor(action);
      if (!fp) return {};
      const elements = await describePage(page, a.type === 'read');
      let { ranked, winner, reason } = rankElements(fp, elements);
      // With an embedding model, the best elements by rules also have their names compared by meaning (12.3c).
      const pool = ctx.similarityFor ? meaningPool(fp, elements, ranked) : [];
      if (ctx.similarityFor && pool.length > 0) {
        const scores = await ctx.similarityFor(action, fp, pool.map((i) => elements[i]?.name ?? ''));
        if (scores && scores.length === pool.length) {
          ({ ranked, winner, reason } = rankElements(fp, elements, new Map(pool.map((i, n) => [i, scores[n] as number]))));
        }
      }
      const best = ranked.slice(0, 3).map(({ description, score }) => ({ description, score }));
      if (!winner) return { result: { action, from, best, ...(reason ? { reason } : {}) } };
      const element = elements[winner.index];
      if (!element) return {};
      // Keep the old target's `within` when the new one still resolves inside it.
      const within = typeof from === 'object' && from.within ? from.within : undefined;
      const tries = targetsFor(element, element.labelText).flatMap((t) => (within && typeof t === 'object' ? [{ ...t, within }, t] : [t]));
      let target: (typeof tries)[number] | undefined;
      for (const t of tries) {
        if (await findsOnly(locate(page, t), winner.index).catch(() => false)) {
          target = t;
          break;
        }
      }
      if (!target) return { result: { action, from, best, reason: `${winner.description} matches, but no readable target finds only it` } };
      // A fix a person rejected for this action is neither proposed again nor used (build plan 12.4).
      if (ctx.rejectedFor && (await ctx.rejectedFor(action)).includes(targetKey(target))) {
        return { result: { action, from, best, reason: `${winner.description} is the likely element, but a person rejected it as the fix for this step` } };
      }
      const evidence = this.config.screenshots === 'off' ? [] : await this.outlined(page, winner.index);
      return {
        result: { action, from, candidate: { target, description: winner.description, score: winner.score, evidence: winner.evidence }, best },
        evidence,
      };
    };
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<{ result?: HealResult; evidence?: Evidence[] }>((resolve) => {
      timer = setTimeout(() => resolve({}), HEAL_BUDGET_MS);
    });
    try {
      return await Promise.race([attempt().catch(() => ({})), budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A screenshot of the page with element `index` of the last heal outlined, for the review of a proposed fix. */
  private async outlined(page: Page, index: number): Promise<Evidence[]> {
    const mark = (on: boolean): Promise<void> =>
      page.evaluate(
        ({ i, on }) => {
          const el = (window as unknown as { __cwHeal?: HTMLElement[] }).__cwHeal?.[i];
          if (!el) return;
          if (on) {
            el.dataset.cwOutline = el.style.outline;
            el.style.outline = '3px solid #e5484d';
          } else {
            el.style.outline = el.dataset.cwOutline ?? '';
            delete el.dataset.cwOutline;
          }
        },
        { i: index, on },
      );
    try {
      await mark(true);
      return await this.screenshot(page, 'Likely fix outlined');
    } catch {
      return [];
    } finally {
      await mark(false).catch(() => undefined);
    }
  }

  private async expect(page: Page, a: Extract<WebAction, { type: 'expect' }>, timeoutMs: number): Promise<string> {
    const loc = locate(page, a.target);
    const what = describeTarget(a.target);
    const checks: string[] = [];
    if (a.count !== undefined) {
      const want = a.count;
      const r = await poll(() => loc.count(), (n) => n === want, timeoutMs);
      if (!r.pass) throw new CheckFailed(`Expected ${want} element(s) matching ${what}, found ${r.last ?? 0}`);
      checks.push(`${want} found`);
    }
    if (a.visible !== undefined) {
      const want = a.visible;
      const r = await poll(() => loc.isVisible(), (v) => v === want, timeoutMs);
      if (!r.pass) throw new CheckFailed(`Expected ${what} to be ${want ? 'visible' : 'hidden'}`);
      checks.push(want ? 'visible' : 'hidden');
    }
    for (const key of ['text', 'contains'] as const) {
      const want = a[key];
      if (want === undefined) continue;
      const r = await poll(
        async () => normalise(await loc.innerText({ timeout: 500 })),
        (t) => (key === 'text' ? t === normalise(want) : t.includes(normalise(want))),
        timeoutMs,
      );
      if (!r.pass) {
        throw new CheckFailed(
          r.last === undefined
            ? `Could not find ${what} to check its text`
            : `Expected ${what} ${key === 'text' ? 'to show' : 'to contain'} "${want}", but it shows "${r.last}"`,
        );
      }
      checks.push(`${key === 'text' ? 'shows' : 'contains'} "${want}"`);
    }
    if (a.value !== undefined) {
      const want = a.value;
      const r = await poll(() => loc.inputValue({ timeout: 500 }), (v) => v === want, timeoutMs);
      if (!r.pass) throw new CheckFailed(`Expected ${what} to have the value "${want}", but it has "${r.last ?? ''}"`);
      checks.push(`value "${want}"`);
    }
    return checks.join(', ');
  }

  private async screenshot(page: Page, label: string): Promise<Evidence[]> {
    try {
      const png = await page.screenshot({ type: 'png', timeout: 5_000 });
      return [{ kind: 'screenshot', label, content: png.toString('base64'), contentType: 'image/png' }];
    } catch {
      return [];
    }
  }

  private session(runId: string): Promise<Session> {
    let s = this.sessions.get(runId);
    if (!s) {
      s = this.openSession();
      this.sessions.set(runId, s);
      s.catch(() => this.sessions.delete(runId));
    }
    return s;
  }

  /** Opens a browser session; `record` (false for the Author's page snapshots) follows web.video and web.trace. */
  private async openSession(record = true): Promise<Session> {
    const browser = await this.launch();
    const { video, trace } = this.config;
    const dir = record && (video !== 'off' || trace !== 'off') ? await mkdtemp(join(tmpdir(), 'cw-web-')) : undefined;
    try {
      const context = await browser.newContext({
        viewport: this.config.viewport,
        ignoreHTTPSErrors: this.config.ignoreHttpsErrors,
        ...(this.config.baseUrl ? { baseURL: this.config.baseUrl } : {}),
        ...(this.config.locale ? { locale: this.config.locale } : {}),
        ...(dir && video !== 'off' ? { recordVideo: { dir } } : {}),
      });
      if (dir && trace !== 'off') await context.tracing.start({ screenshots: true, snapshots: true });
      return { context, page: await context.newPage(), ...(dir ? { dir } : {}) };
    } catch (e) {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      if (video !== 'off' && /ffmpeg/i.test((e as Error).message ?? '')) {
        throw new EngineError("Recording a video needs Playwright's ffmpeg. Run: npx playwright-core install ffmpeg, or set web.video: off");
      }
      throw e;
    }
  }

  /** Closes a session, saving its trace and video first when they are recorded. */
  private async closeSession(session: Session): Promise<Recording | undefined> {
    const { context, page, dir } = session;
    if (!dir) {
      await context.close().catch(() => undefined);
      return undefined;
    }
    const recording: Recording = { dir };
    if (this.config.trace !== 'off') {
      const path = join(dir, 'trace.zip');
      // Stopping fails when the browser is gone; the run still ends, without a trace.
      if (await context.tracing.stop({ path }).then(() => true, () => false)) recording.trace = path;
    }
    const video = page.video();
    await context.close().catch(() => undefined);
    if (video) recording.video = await video.path().catch(() => undefined);
    return recording;
  }

  private keep(runId: string, recording: Promise<Recording | undefined>): void {
    this.recordings.set(runId, [...(this.recordings.get(runId) ?? []), recording]);
  }

  /** Reads the wanted recordings as evidence and deletes their temporary files. */
  private async collect(recordings: (Recording | undefined)[], ending: RunEnding | undefined, discard = false): Promise<Evidence[]> {
    const wanted = (mode: WebConfig['video']): boolean => !discard && (mode === 'on' || (mode === 'on-failure' && ending?.passed !== true));
    const many = recordings.filter(Boolean).length > 1;
    const out: Evidence[] = [];
    for (const [i, r] of recordings.filter((x): x is Recording => x !== undefined).entries()) {
      const n = many ? ` ${i + 1}` : '';
      try {
        if (r.video && wanted(this.config.video)) {
          out.push({ kind: 'video', label: `Browser video${n}`, content: (await readFile(r.video)).toString('base64'), contentType: 'video/webm' });
        }
        if (r.trace && wanted(this.config.trace)) {
          out.push({ kind: 'trace', label: `Playwright trace${n}`, content: (await readFile(r.trace)).toString('base64'), contentType: 'application/zip' });
        }
      } catch {
        // A recording that could not be read is left out; the run's result does not depend on it.
      } finally {
        await rm(r.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return out;
  }

  private launch(): Promise<Browser> {
    if (!this.browser) {
      this.browser = this.startBrowser();
      this.browser.catch(() => {
        this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async startBrowser(): Promise<Browser> {
    let pw: typeof import('playwright-core');
    try {
      pw = await import('playwright-core');
    } catch {
      throw new EngineError('The Web channel needs the playwright-core package. Run: npm install');
    }
    const { browser, channel, headless, slowMo } = this.config;
    try {
      return await pw[browser].launch({ headless, slowMo, ...(channel ? { channel } : {}) });
    } catch (e) {
      const msg = (e as Error).message ?? '';
      if (/Executable doesn't exist|is not found at|not installed/i.test(msg)) {
        throw new EngineError(
          channel
            ? `The installed ${channel} browser was not found on this machine`
            : `The ${browser} browser is not installed. Run: npx playwright-core install ${browser === 'chromium' ? 'chromium chromium-headless-shell' : browser}` +
                (browser === 'chromium' ? ', or set web.channel: msedge (or chrome) to use an installed browser' : ''),
        );
      }
      throw new EngineError(`Could not start the ${channel ?? browser} browser: ${msg.split('\n')[0]}`);
    }
  }

  /**
   * Opens a page in a fresh session and returns its accessibility snapshot (roles and accessible names),
   * used to ground the AI Author in the real page. Relative paths use web.baseUrl.
   */
  async snapshot(url: string, timeoutMs = 30_000): Promise<{ url: string; title: string; snapshot: string }> {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !this.config.baseUrl) {
      throw new EngineError(`"${url}" is a relative path. Set web.baseUrl in the environment file, or use a full URL`);
    }
    const { context, page } = await this.openSession(false);
    try {
      page.setDefaultTimeout(timeoutMs);
      await page.goto(url, { waitUntil: 'load' });
      return { url: page.url(), title: await page.title(), snapshot: await page.locator('body').ariaSnapshot() };
    } catch (e) {
      throw new EngineError(`Could not read the page ${url}: ${((e as Error).message ?? String(e)).split('\n')[0]}`);
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  /**
   * The page the run's browser session is on now (the Author's explorer, ADR 0039), or undefined when the run has
   * not opened a browser yet.
   */
  async currentPage(runId: string, timeoutMs = 30_000): Promise<{ url: string; title: string; snapshot: string } | undefined> {
    const s = this.sessions.get(runId);
    if (!s) return undefined;
    const { page } = await s;
    try {
      await page.waitForLoadState('load', { timeout: timeoutMs }).catch(() => undefined);
      return { url: page.url(), title: await page.title(), snapshot: await page.locator('body').ariaSnapshot({ timeout: timeoutMs }) };
    } catch (e) {
      throw new EngineError(`Could not read the page the browser is on (${page.url()}): ${((e as Error).message ?? String(e)).split('\n')[0]}`);
    }
  }

  /**
   * Closes the run's browser session and returns its video and trace when web.video or web.trace keeps them:
   * `on` always, `on-failure` unless `ending` says the run passed.
   */
  async endRun(runId: string, ending?: RunEnding): Promise<Evidence[]> {
    return this.finish(runId, ending, false);
  }

  private async finish(runId: string, ending: RunEnding | undefined, discard: boolean): Promise<Evidence[]> {
    const s = this.sessions.get(runId);
    this.sessions.delete(runId);
    if (s) this.keep(runId, s.then((x) => this.closeSession(x)).catch(() => undefined));
    const recordings = await Promise.all(this.recordings.get(runId) ?? []);
    this.recordings.delete(runId);
    return this.collect(recordings, ending, discard);
  }

  /** Closes every session and the browser; recordings of runs that never ended are deleted. */
  async close(): Promise<void> {
    await Promise.allSettled([...new Set([...this.sessions.keys(), ...this.recordings.keys()])].map((id) => this.finish(id, undefined, true)));
    const b = this.browser;
    this.browser = undefined;
    if (b) await b.then((x) => x.close()).catch(() => undefined);
  }
}
