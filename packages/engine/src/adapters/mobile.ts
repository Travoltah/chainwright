/**
 * The mobile channel (ADR 0061): mobile steps drive an Appium 3 server over W3C WebDriver HTTP, one action at a time.
 * Before each action the adapter reads the page source and finds the target itself (mobile-screen.ts), then acts on
 * that element through its absolute XPath. One Appium session serves every mobile step of a flow run.
 */
import { z } from 'zod';
import {
  describeMobileAction,
  describeMobileTarget,
  DURATION_PATTERN,
  parseDuration,
  parseMobileAction,
  WebActionError,
  type MobileAction,
  type MobileDirection,
  type MobileTarget,
  type Step,
} from '@chainwright/flow-schema';
import { EngineError, StepError } from '../errors.js';
import { absoluteXPath, appOf, findAll, isEnabled, labelOf, parseScreen, screenTexts, TargetProblem, textOf, type MobilePlatform, type ScreenNode } from './mobile-screen.js';
import { meaningPool, rankElements, targetKey, type HealMode, type HealResult } from '../heal.js';
import { describeScreen, findsOnlyNode, mobileFingerprint, mobileTargetsFor, MOBILE_HEALABLE, outlineScreen } from './mobile-heal.js';
import { ACTION_LOG_TYPE, type AdapterContext, type ChannelAdapter, type ElementFingerprint, type Evidence, type StepOutput } from './types.js';

const SECRET_NAME = /^[a-z][a-z0-9_]*$/;

const MobileConfigSchema = z
  .strictObject({
    /** The Appium server. */
    server: z
      .string()
      .url('Use the full address of the Appium server, for example http://127.0.0.1:4723')
      .refine((s) => {
        const u = new URL(s);
        return !u.username && !u.password;
      }, 'Put no user name or password in the server address. Use username, with passwordSecret naming the secret that holds the password'),
    /** For device farms: sent as basic auth, with the secret passwordSecret as the password. */
    username: z.string().min(1).optional(),
    passwordSecret: z.string().regex(SECRET_NAME, 'passwordSecret names a secret, such as farm_key (lower-case letters, digits and _)').optional(),
    platform: z.enum(['android', 'ios'], { message: 'platform is android (iOS follows, ADR 0061)' }).default('android'),
    /** A path or URL the Appium server can read (.apk). */
    app: z.string().min(1).optional(),
    /** An installed app: its package and activity. */
    appPackage: z.string().min(1).optional(),
    appActivity: z.string().min(1).optional(),
    /** A device name or id, such as emulator-5554. */
    device: z.string().min(1).optional(),
    /** Extra capabilities, passed through; `appium:` is added to names without a prefix. */
    capabilities: z.record(z.string(), z.unknown()).default({}),
    actionTimeout: z.string().regex(DURATION_PATTERN, 'Use a duration such as 500ms, 10s or 1m').default('10s'),
    screenshots: z.enum(['every-step', 'on-failure', 'off']).default('every-step'),
    /** True: the app starts with fresh data for every run. */
    reset: z.boolean().default(true),
    heal: z.enum(['suggest', 'use', 'off']).default('suggest'),
  })
  .superRefine((c, ctx) => {
    if (c.platform === 'ios') ctx.addIssue({ code: 'custom', path: ['platform'], message: 'iOS is not built yet; only android runs today (ADR 0061)' });
    if (!c.app && !c.appPackage) ctx.addIssue({ code: 'custom', path: ['app'], message: 'Name the app: app (a path or URL to the .apk the Appium server can read), or appPackage and appActivity for an installed app' });
    if (c.appPackage && !c.appActivity && !c.app) ctx.addIssue({ code: 'custom', path: ['appActivity'], message: 'An installed app needs appActivity too, such as .MainActivity' });
    if (Boolean(c.username) !== Boolean(c.passwordSecret)) ctx.addIssue({ code: 'custom', path: [c.username ? 'passwordSecret' : 'username'], message: 'username and passwordSecret go together' });
  });

export type MobileConfig = z.output<typeof MobileConfigSchema>;

/** Validates the `mobile:` section of an environment file. Undefined when the file has none. */
export function parseMobileConfig(raw: unknown): MobileConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = MobileConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `.${first.path.map(String).join('.')}` : '';
    throw new EngineError(`mobile${where}: ${first?.message ?? 'invalid settings'}`);
  }
  return parsed.data;
}

const W3C_CAPABILITIES = new Set(['platformName', 'browserName', 'browserVersion', 'acceptInsecureCerts', 'pageLoadStrategy', 'proxy', 'timeouts', 'unhandledPromptBehavior']);

/** The capabilities a session starts with (ADR 0061 section 2). */
export function mobileCapabilities(config: MobileConfig): Record<string, unknown> {
  const caps: Record<string, unknown> = { platformName: 'Android', 'appium:automationName': 'UiAutomator2', 'appium:newCommandTimeout': 300 };
  if (config.app) caps['appium:app'] = config.app;
  if (config.appPackage) caps['appium:appPackage'] = config.appPackage;
  if (config.appActivity) caps['appium:appActivity'] = config.appActivity;
  if (config.device) caps['appium:deviceName'] = config.device;
  caps['appium:noReset'] = !config.reset;
  for (const [name, value] of Object.entries(config.capabilities)) caps[name.includes(':') || W3C_CAPABILITIES.has(name) ? name : `appium:${name}`] = value;
  return caps;
}

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
/** Android key codes for `press` (ADR 0061 section 5). */
const KEYCODES: Record<string, number> = { back: 4, enter: 66, home: 3, search: 84 };

/** A WebDriver error answer or an Appium server that cannot be reached. */
export class WebDriverError extends Error {
  constructor(
    message: string,
    /** The WebDriver error code, such as "no such element". */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** The few W3C WebDriver commands mobile steps use, over fetch. */
export class WebDriverClient {
  private readonly base: string;

  constructor(
    server: string,
    private readonly auth: string | undefined,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.base = server.replace(/\/+$/, '');
  }

  async command<T = unknown>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json', ...(this.auth ? { authorization: this.auth } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : method === 'POST' ? { body: '{}' } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new WebDriverError(`Could not reach the Appium server at ${this.base} (${(e as Error).message}). Start it (appium), or check mobile.server.`);
    }
    const text = await res.text();
    let parsed: { value?: unknown } | undefined;
    try {
      parsed = text ? (JSON.parse(text) as { value?: unknown }) : {};
    } catch {
      throw new WebDriverError(`${this.base} answered ${res.status} with something that is not WebDriver JSON. Check that mobile.server is an Appium server.`);
    }
    const value = parsed?.value as { error?: string; message?: string } | undefined;
    if (!res.ok || (value && typeof value === 'object' && typeof value.error === 'string')) {
      if (res.status === 401 || res.status === 403) throw new WebDriverError(`The Appium server refused the sign-in (HTTP ${res.status}). Check mobile.username and the secret passwordSecret names.`, 'unauthorized');
      const message = (value?.message ?? text).split('\n')[0] ?? '';
      throw new WebDriverError(`The Appium server answered ${res.status}${value?.error ? ` (${value.error})` : ''}: ${message.slice(0, 300)}`, value?.error);
    }
    return parsed?.value as T;
  }
}

/** A failed check, which fails the step rather than stopping it with an error. */
class CheckFailed extends Error {}

interface Session {
  id: string;
  client: WebDriverClient;
  /** The app's package, for launch. */
  app?: string;
  /** Kept in the run's memory (orchestrated runs): other workers carry on with it, and close() leaves it open. */
  remembered?: boolean;
}

/** What an orchestrated run remembers of its Appium session, in the mobile adapter's memory (ADR 0061). */
export interface RememberedMobileSession {
  id: string;
  app?: string;
}

const SESSION_KEY = 'session';
/** Where the run's memory keeps targets healed with `heal: use`, by the old target written as JSON (as for web). */
const HEALED_TARGETS = 'healedTargets';
/** The longest a heal attempt may take; the step then ends as it would have without one. */
const HEAL_BUDGET_MS = 10_000;

type Candidate = NonNullable<HealResult['candidate']>;
/** The element an action found, and the screen it was found on: for its fingerprint. */
interface Seen {
  node?: ScreenNode;
  root?: ScreenNode;
}
const targetOf = (a: MobileAction): MobileTarget | undefined => ('target' in a ? a.target : undefined);
const asTarget = (t: MobileTarget): HealResult['from'] => t as HealResult['from'];

function basicAuth(config: MobileConfig, secrets: Record<string, string>): string | undefined {
  if (!config.username || !config.passwordSecret) return undefined;
  const password = secrets[config.passwordSecret];
  if (password === undefined) {
    throw new EngineError(`The secret "${config.passwordSecret}" (mobile.passwordSecret) is not set. Set CW_SECRET_${config.passwordSecret.toUpperCase()}, or add it to the secrets folder.`);
  }
  return `Basic ${Buffer.from(`${config.username}:${password}`).toString('base64')}`;
}

/**
 * Ends the Appium session an orchestrated run kept in its memory (`memory` is the mobile adapter's memory for the
 * run), when the flow finishes. Does nothing when there is none; a session Appium already closed is fine.
 */
export async function endRememberedMobileSession(config: MobileConfig | undefined, secrets: Record<string, string>, memory: Record<string, unknown> | undefined, fetchImpl: typeof fetch = globalThis.fetch): Promise<boolean> {
  const remembered = memory?.[SESSION_KEY] as RememberedMobileSession | undefined;
  if (!config || !remembered?.id) return false;
  const client = new WebDriverClient(config.server, basicAuth(config, secrets), fetchImpl);
  await client.command('DELETE', `/session/${remembered.id}`).catch(() => undefined);
  return true;
}

/** The mobile channel adapter (ADR 0061). */
export class MobileAdapter implements ChannelAdapter {
  readonly channel = 'mobile' as const;
  private readonly sessions = new Map<string, Promise<Session>>();

  constructor(
    private readonly config: MobileConfig | undefined,
    private readonly secrets: Record<string, string> = {},
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  private get platform(): MobilePlatform {
    return this.config?.platform ?? 'android';
  }

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'mobile' || !step.actions?.length) throw new EngineError('The Mobile channel needs actions');
    const config = this.config;
    if (!config) {
      throw new EngineError(
        'Mobile steps need a mobile: section in the environment, with the Appium server and the app, for example mobile: { server: "http://127.0.0.1:4723", app: /builds/app.apk }.',
      );
    }
    const actions = step.actions.map((raw, i) => {
      try {
        return parseMobileAction(raw);
      } catch (e) {
        throw new EngineError(`Action ${i + 1}: ${e instanceof WebActionError ? e.message : String(e)}`);
      }
    });

    const session = await this.session(ctx, config);
    // A timed-out step leaves the app in an unknown state; end the session so later steps start clean.
    const onAbort = (): void => {
      this.sessions.delete(ctx.runId);
      if (ctx.memory) delete ctx.memory[SESSION_KEY];
      void this.deleteSession(session);
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const actionTimeout = Math.max(100, Math.min(parseDuration(config.actionTimeout), ctx.timeoutMs));
    const values: Record<string, unknown> = {};
    const log: string[] = [];
    const evidence: Evidence[] = [];
    const transcript = (): Evidence => ({ kind: 'transcript', label: 'Mobile actions', content: log.join('\n'), contentType: ACTION_LOG_TYPE });
    const fingerprints: ElementFingerprint[] = [];
    const mode: HealMode = ctx.heal ?? config.heal;
    // Targets healed earlier in this flow run (`heal: use`), kept in the run's memory so later steps, retries and
    // orchestrator activities use them too (ADR 0048).
    const healedTargets = (ctx.memory?.[HEALED_TARGETS] ?? {}) as Record<string, Candidate>;
    /** The first heal this step went on with. */
    let stepHeal: HealResult | undefined;

    try {
      for (let i = 0; i < actions.length; i++) {
        const written = actions[i] as MobileAction;
        const writtenTarget = targetOf(written);
        const carried = mode === 'use' && writtenTarget ? healedTargets[JSON.stringify(writtenTarget)] : undefined;
        const a = carried ? ({ ...written, target: carried.target } as MobileAction) : written;
        if (carried && writtenTarget) stepHeal ??= { action: i, from: asTarget(writtenTarget), candidate: carried, best: [], used: true, carried: true };
        const started = performance.now();
        try {
          const seen: Seen = {};
          const note = await this.perform(session, a, values, evidence, actionTimeout, ctx.signal, seen);
          // The element as it was just before the action. A healed target is not reviewed yet, so its element does
          // not replace the one the flow file names.
          const target = targetOf(a);
          if (ctx.fingerprints && !carried && MOBILE_HEALABLE.has(a.type) && target && seen.node && seen.root) {
            fingerprints.push(mobileFingerprint(seen.node, seen.root, this.platform, i, a.type, target));
          }
          const was = carried && writtenTarget ? `healed earlier from ${describeMobileTarget(writtenTarget)}` : '';
          log.push(`✓ ${i + 1}. ${describeMobileAction(a)}${note || was ? ` (${[note, was].filter(Boolean).join('; ')})` : ''} ${Math.round(performance.now() - started)} ms`);
        } catch (e) {
          if (ctx.signal.aborted) throw e;
          if (session.remembered && e instanceof WebDriverError && e.code === 'invalid session id') {
            // Appium ended the session (it closes sessions idle for newCommandTimeout, 5 minutes by default).
            this.sessions.delete(ctx.runId);
            if (ctx.memory) delete ctx.memory[SESSION_KEY];
            throw new EngineError(
              'The Appium session for this run has ended: Appium closes sessions left idle for newCommandTimeout (300 seconds unless mobile.capabilities sets it). The next mobile step starts a new session.',
            );
          }
          const message = (e as Error).message;
          log.push(`✗ ${i + 1}. ${describeMobileAction(a)}: ${message}`);
          const atFailure = config.screenshots === 'off' ? [] : await this.screenshot(session, 'At failure');
          const source = await this.source(session).catch(() => undefined);
          const missing = e instanceof TargetProblem && e.found === 0 && MOBILE_HEALABLE.has(a.type) && !carried;
          const healed = missing && mode !== 'off' && source ? await this.heal(source, written, i, ctx) : undefined;
          const candidate = healed?.candidate;
          let tried = '';
          if (mode === 'use' && candidate && healed && writtenTarget && !ctx.signal.aborted) {
            const retry = { ...a, target: candidate.target } as MobileAction;
            const again = performance.now();
            try {
              const note = await this.perform(session, retry, values, evidence, actionTimeout, ctx.signal);
              log.push(`✓ ${i + 1}. ${describeMobileAction(retry)} (healed from ${describeMobileTarget(writtenTarget)}, match ${candidate.score}${note ? `; ${note}` : ''}) ${Math.round(performance.now() - again)} ms`);
              healedTargets[JSON.stringify(writtenTarget)] = candidate;
              if (ctx.memory) ctx.memory[HEALED_TARGETS] = healedTargets;
              evidence.push(...atFailure);
              stepHeal ??= { ...healed, used: true };
              continue;
            } catch (retryError) {
              if (ctx.signal.aborted) throw retryError;
              tried = `, but trying it failed: ${(retryError as Error).message}`;
            }
          }
          const hint = candidate ? `. It is probably ${candidate.description} now (match ${candidate.score})${tried}; the proposed fix is kept with this run` : '';
          throw new StepError(`Action ${i + 1} (${describeMobileAction(a)}): ${message}${hint}`, {
            failed: e instanceof CheckFailed,
            evidence: [transcript(), ...evidence, ...atFailure, ...(source ? [{ kind: 'response' as const, label: 'Screen at failure (page source)', content: source, contentType: 'application/xml' }] : [])],
            ...(healed ? { heal: healed } : {}),
          });
        }
      }
      const screen = parseScreen(await this.source(session));
      const shots = config.screenshots === 'every-step' ? await this.screenshot(session, 'After the step') : [];
      const texts = screenTexts(screen, this.platform);
      return {
        data: { values, screen: texts, app: appOf(screen, this.platform) ?? null },
        text: texts.join('\n'),
        evidence: [transcript(), ...evidence, ...shots],
        ...(fingerprints.length > 0 ? { fingerprints } : {}),
        ...(stepHeal ? { heal: stepHeal } : {}),
      };
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The run's session. In orchestrated runs (`ctx.durable`) its id is kept in the run's memory, so a step on another
   * worker, or a later activity, carries on with the same Appium session (ADR 0061 section 7).
   */
  private session(ctx: Pick<AdapterContext, 'runId' | 'signal' | 'durable' | 'memory'>, config: MobileConfig): Promise<Session> {
    let open = this.sessions.get(ctx.runId);
    if (!open) {
      const remembered = ctx.durable ? (ctx.memory?.[SESSION_KEY] as RememberedMobileSession | undefined) : undefined;
      open = remembered?.id
        ? Promise.resolve({ id: remembered.id, client: new WebDriverClient(config.server, basicAuth(config, this.secrets), this.fetchImpl), ...(remembered.app ? { app: remembered.app } : {}), remembered: true })
        : this.startSession(config, ctx.signal).then((s) => {
            if (!ctx.durable || !ctx.memory) return s;
            ctx.memory[SESSION_KEY] = { id: s.id, ...(s.app ? { app: s.app } : {}) } satisfies RememberedMobileSession;
            return { ...s, remembered: true };
          });
      this.sessions.set(ctx.runId, open);
      open.catch(() => this.sessions.delete(ctx.runId));
    }
    return open;
  }

  private async startSession(config: MobileConfig, signal: AbortSignal): Promise<Session> {
    const client = new WebDriverClient(config.server, basicAuth(config, this.secrets), this.fetchImpl);
    const caps = mobileCapabilities(config);
    let started: { sessionId?: string; capabilities?: Record<string, unknown> };
    try {
      started = await client.command('POST', '/session', { capabilities: { alwaysMatch: caps, firstMatch: [{}] } }, signal);
    } catch (e) {
      if (e instanceof WebDriverError) throw new EngineError(`Could not start the app on the Appium server: ${e.message}`);
      throw e;
    }
    if (!started?.sessionId) throw new EngineError(`The Appium server at ${config.server} did not start a session. Check that it is an Appium server and that a device is attached.`);
    const app = config.appPackage ?? (started.capabilities?.['appPackage'] as string | undefined) ?? (started.capabilities?.['appium:appPackage'] as string | undefined);
    return { id: started.sessionId, client, ...(app ? { app } : {}) };
  }

  private async deleteSession(session: Session): Promise<void> {
    await session.client.command('DELETE', `/session/${session.id}`).catch(() => undefined);
  }

  private source(session: Session): Promise<string> {
    return session.client.command<string>('GET', `/session/${session.id}/source`);
  }

  private async screenshot(session: Session, label: string): Promise<Evidence[]> {
    try {
      const png = await session.client.command<string>('GET', `/session/${session.id}/screenshot`);
      return typeof png === 'string' && png ? [{ kind: 'screenshot', label, content: png, contentType: 'image/png' }] : [];
    } catch {
      return [];
    }
  }

  /**
   * Looks for the element a missing target most likely means now (ADR 0048), on the screen at the failure: its
   * elements are ranked against the fingerprint from the last passing run, and a clear winner gets a readable mobile
   * target that finds only it. Best effort: anything that goes wrong, or takes longer than HEAL_BUDGET_MS, gives none.
   */
  private async heal(source: string, a: MobileAction, action: number, ctx: AdapterContext): Promise<HealResult | undefined> {
    const from = targetOf(a);
    const lookFor = ctx.fingerprintFor;
    if (!lookFor || !from || ctx.signal.aborted) return undefined;
    const attempt = async (): Promise<HealResult | undefined> => {
      const fp = await lookFor(action);
      if (!fp) return undefined;
      const root = parseScreen(source);
      const { nodes, elements } = describeScreen(root, this.platform);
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
      const base = { action, from: asTarget(from), best };
      if (!winner) return { ...base, ...(reason ? { reason } : {}) };
      const element = elements[winner.index];
      const node = nodes[winner.index];
      if (!element || !node) return undefined;
      // Keep the old target's `within` when the new one still finds only the element inside it.
      const tries = mobileTargetsFor(element).flatMap((t) => (from.within ? [{ ...t, within: from.within }, t] : [t]));
      const target = tries.find((t) => findsOnlyNode(root, t, node, this.platform));
      if (!target) return { ...base, reason: `${winner.description} matches, but no readable target finds only it` };
      // A fix a person rejected for this action is neither proposed again nor used (build plan 12.4).
      if (ctx.rejectedFor && (await ctx.rejectedFor(action)).includes(targetKey(asTarget(target)))) {
        return { ...base, reason: `${winner.description} is the likely element, but a person rejected it as the fix for this step` };
      }
      return { ...base, candidate: { target: asTarget(target), description: winner.description, score: winner.score, evidence: winner.evidence } };
    };
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), HEAL_BUDGET_MS);
    });
    try {
      return await Promise.race([attempt().catch(() => undefined), budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  private script(session: Session, script: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    return session.client.command('POST', `/session/${session.id}/execute/sync`, { script, args: [args] }, signal);
  }

  /** Polls the screen until `ok` holds for the target's elements, or the time is up; returns the last reading. */
  private async poll(session: Session, target: MobileTarget, ok: (found: ScreenNode[]) => boolean, timeoutMs: number, signal: AbortSignal): Promise<{ pass: boolean; found: ScreenNode[]; root?: ScreenNode; problem?: Error }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let found: ScreenNode[] = [];
      let problem: Error | undefined;
      try {
        const root = parseScreen(await this.source(session));
        found = findAll(root, target, this.platform);
        if (ok(found)) return { pass: true, found, root };
      } catch (e) {
        if (signal.aborted || e instanceof WebDriverError) throw e;
        problem = e as Error;
      }
      if (Date.now() >= deadline) return { pass: false, found, ...(problem ? { problem } : {}) };
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Waits for exactly one element and returns its WebDriver id. */
  private async element(session: Session, target: MobileTarget, timeoutMs: number, signal: AbortSignal, seen?: Seen): Promise<{ id: string; node: ScreenNode }> {
    const read = await this.poll(session, target, (found) => found.length === 1, timeoutMs, signal);
    if (!read.pass) {
      if (read.problem) throw read.problem;
      const seconds = `${Math.round(timeoutMs / 100) / 10}s`;
      if (read.found.length === 0) throw new TargetProblem(`Could not find ${describeMobileTarget(target)} on the screen within ${seconds}`, 0);
      throw new TargetProblem(`${describeMobileTarget(target)} matches ${read.found.length} elements. Add nth: 0 or within: to pick one`, read.found.length);
    }
    const node = read.found[0] as ScreenNode;
    if (seen) {
      seen.node = node;
      if (read.root) seen.root = read.root;
    }
    const ref = await session.client.command<Record<string, string>>('POST', `/session/${session.id}/element`, { using: 'xpath', value: absoluteXPath(node) }, signal);
    const id = ref?.[ELEMENT];
    if (!id) throw new Error(`The Appium server could not give ${describeMobileTarget(target)} as an element`);
    return { id, node };
  }

  private async swipe(session: Session, direction: MobileDirection, signal: AbortSignal): Promise<void> {
    const rect = await session.client.command<{ width: number; height: number }>('GET', `/session/${session.id}/window/rect`, undefined, signal);
    const w = rect?.width ?? 1080;
    const h = rect?.height ?? 1920;
    // The finger moves the other way from the content: to see what is below, swipe up.
    type Point = { x: number; y: number };
    const paths: Record<MobileDirection, [Point, Point]> = {
      up: [{ x: w / 2, y: h * 0.7 }, { x: w / 2, y: h * 0.3 }],
      down: [{ x: w / 2, y: h * 0.3 }, { x: w / 2, y: h * 0.7 }],
      left: [{ x: w * 0.8, y: h / 2 }, { x: w * 0.2, y: h / 2 }],
      right: [{ x: w * 0.2, y: h / 2 }, { x: w * 0.8, y: h / 2 }],
    };
    const [from, to] = paths[direction];
    const point = (p: { x: number; y: number }) => ({ x: Math.round(p.x), y: Math.round(p.y) });
    await session.client.command('POST', `/session/${session.id}/actions`, {
      actions: [
        {
          type: 'pointer',
          id: 'finger',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, ...point(from) },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerMove', duration: 400, ...point(to) },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    }, signal);
    await session.client.command('DELETE', `/session/${session.id}/actions`, undefined, signal).catch(() => undefined);
  }

  private async perform(session: Session, a: MobileAction, values: Record<string, unknown>, evidence: Evidence[], timeoutMs: number, signal: AbortSignal, seen?: Seen): Promise<string | void> {
    const path = `/session/${session.id}`;
    switch (a.type) {
      case 'launch': {
        if (!session.app) throw new Error('Cannot tell which app to launch. Set mobile.appPackage in the environment');
        if (a.fresh) {
          await this.script(session, 'mobile: terminateApp', { appId: session.app }, signal);
          await this.script(session, 'mobile: clearApp', { appId: session.app }, signal);
        }
        await this.script(session, 'mobile: activateApp', { appId: session.app }, signal);
        return;
      }
      case 'tap': {
        const { id } = await this.element(session, a.target, timeoutMs, signal, seen);
        await session.client.command('POST', `${path}/element/${id}/click`, {}, signal);
        return;
      }
      case 'fill': {
        const { id } = await this.element(session, a.target, timeoutMs, signal, seen);
        await session.client.command('POST', `${path}/element/${id}/clear`, {}, signal);
        await session.client.command('POST', `${path}/element/${id}/value`, { text: a.value }, signal);
        return;
      }
      case 'press':
        if (a.key === 'back') await session.client.command('POST', `${path}/back`, {}, signal);
        else await this.script(session, 'mobile: pressKey', { keycode: KEYCODES[a.key] }, signal);
        return;
      case 'hideKeyboard':
        await this.script(session, 'mobile: hideKeyboard', {}, signal).catch((e: unknown) => {
          // No keyboard showing is not a problem.
          if (!(e instanceof WebDriverError) || !/keyboard/i.test(e.message)) throw e;
        });
        return;
      case 'swipe':
        await this.swipe(session, a.direction, signal);
        return;
      case 'scroll': {
        const finger: MobileDirection = { down: 'up', up: 'down', left: 'right', right: 'left' }[a.direction] as MobileDirection;
        for (let swipes = 0; ; swipes++) {
          const found = findAll(parseScreen(await this.source(session)), a.to, this.platform);
          if (found.length > 0) return swipes ? `${swipes} swipe${swipes === 1 ? '' : 's'}` : undefined;
          if (swipes === 10) throw new TargetProblem(`Could not find ${describeMobileTarget(a.to)} after scrolling ${a.direction} 10 times`, 0);
          await this.swipe(session, finger, signal);
        }
      }
      case 'waitFor': {
        const read = await this.poll(session, a.target, (found) => (a.state === 'visible' ? found.length > 0 : found.length === 0), timeoutMs, signal);
        if (!read.pass) {
          if (read.problem) throw read.problem;
          throw new TargetProblem(
            a.state === 'visible' ? `Could not find ${describeMobileTarget(a.target)} on the screen within ${timeoutMs / 1000}s` : `${describeMobileTarget(a.target)} was still on the screen after ${timeoutMs / 1000}s`,
            read.found.length,
          );
        }
        return;
      }
      case 'expect':
        return this.expect(session, a, timeoutMs, signal);
      case 'read': {
        const { node } = await this.element(session, a.target, timeoutMs, signal, seen);
        const value = a.attribute ? node.attributes[a.attribute] : textOf(node, this.platform) || labelOf(node, this.platform);
        if (value === undefined) throw new Error(`${describeMobileTarget(a.target)} has no "${a.attribute}" attribute`);
        values[a.name] = value;
        return `${a.name} = ${JSON.stringify(value)}`;
      }
      case 'screenshot':
        evidence.push(...(await this.screenshot(session, a.label)));
        return;
    }
  }

  private async expect(session: Session, a: Extract<MobileAction, { type: 'expect' }>, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const shown = (n: ScreenNode): string => textOf(n, this.platform) || labelOf(n, this.platform);
    const one = (found: ScreenNode[]): ScreenNode | undefined => (found.length === 1 ? found[0] : undefined);
    const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
    const ok = (found: ScreenNode[]): boolean => {
      if (a.count !== undefined && found.length !== a.count) return false;
      if (a.visible === false) return found.length === 0;
      if (a.visible === true && found.length === 0) return false;
      const needsOne = a.text !== undefined || a.contains !== undefined || a.value !== undefined || a.enabled !== undefined;
      if (!needsOne) return true;
      const n = one(found);
      if (!n) return false;
      if (a.text !== undefined && shown(n) !== norm(a.text)) return false;
      if (a.contains !== undefined && !shown(n).includes(norm(a.contains))) return false;
      if (a.value !== undefined && textOf(n, this.platform) !== norm(a.value)) return false;
      if (a.enabled !== undefined && isEnabled(n) !== a.enabled) return false;
      return true;
    };
    const read = await this.poll(session, a.target, ok, timeoutMs, signal);
    if (read.pass) return;
    if (read.problem) throw read.problem;
    const what = describeMobileTarget(a.target);
    const found = read.found;
    if (a.count !== undefined && found.length !== a.count) throw new CheckFailed(`expected ${a.count} of ${what}, found ${found.length}`);
    if (a.visible === false) throw new CheckFailed(`expected ${what} not to be on the screen, but it is`);
    if (found.length === 0) throw new CheckFailed(`Could not find ${what} on the screen within ${timeoutMs / 1000}s`);
    if (found.length > 1) throw new CheckFailed(`${what} matches ${found.length} elements. Add nth: 0 or within: to pick one`);
    const n = found[0] as ScreenNode;
    if (a.text !== undefined) throw new CheckFailed(`expected ${what} to read ${JSON.stringify(norm(a.text))}, but it reads ${JSON.stringify(shown(n))}`);
    if (a.contains !== undefined) throw new CheckFailed(`expected ${what} to contain ${JSON.stringify(norm(a.contains))}, but it reads ${JSON.stringify(shown(n))}`);
    if (a.value !== undefined) throw new CheckFailed(`expected ${what} to hold ${JSON.stringify(norm(a.value))}, but it holds ${JSON.stringify(textOf(n, this.platform))}`);
    throw new CheckFailed(`expected ${what} to be ${a.enabled ? 'enabled' : 'disabled'}, but it is ${isEnabled(n) ? 'enabled' : 'disabled'}`);
  }

  async endRun(runId: string): Promise<void> {
    const open = this.sessions.get(runId);
    if (!open) return;
    this.sessions.delete(runId);
    const session = await open.catch(() => undefined);
    if (session) await this.deleteSession(session);
  }

  /**
   * The screen the run's session is on, starting the session (which opens the app) when the run has none yet, as the
   * Author's explorer shows it (build plan 19.5b): the app in front and an outline of its elements. Undefined when
   * the environment has no mobile: section.
   */
  async screenOutline(runId: string, signal: AbortSignal): Promise<{ app: string; elements: string } | undefined> {
    const read = await this.screen(runId, signal);
    return read && { app: read.app, elements: outlineScreen(read.root, read.platform) };
  }

  /**
   * The screen the run's session is on, read from its page source, starting the session when the run has none yet.
   * The mobile recorder lists its elements (ADR 0062). Undefined when the environment has no mobile: section.
   */
  async screen(runId: string, signal: AbortSignal): Promise<{ app: string; root: ScreenNode; platform: MobilePlatform; source: string } | undefined> {
    if (!this.config) return undefined;
    const session = await this.session({ runId, signal, durable: false }, this.config);
    const source = await this.source(session);
    const root = parseScreen(source);
    return { app: appOf(root, this.platform) ?? session.app ?? '', root, platform: this.platform, source };
  }

  /** Ends the sessions this adapter started, except those an orchestrated run keeps in its memory for later steps. */
  async close(): Promise<void> {
    const open = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(
      open.map(async (s) => {
        const session = await s;
        if (!session.remembered) await this.deleteSession(session);
      }),
    );
  }
}

/** The key WebDriver answers element references under. */
export const WEBDRIVER_ELEMENT = ELEMENT;
