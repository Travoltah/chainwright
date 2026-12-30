/**
 * The Author's explorer (build plan slice 6.8, ADR 0039): runs a flow's earlier steps for real, in one browser
 * session, so each web step can be written against the page it starts on. The Author asks for the page before each
 * web step in run order; the explorer runs every step it has not run yet up to that step, then reads the browser's
 * page. It stops for good at a step that has no channel details yet or does not pass. Mobile steps are explored
 * the same way, with the app's screen instead of the page (build plan 19.5b).
 */
import { randomUUID } from 'node:crypto';
import { isCompiled, parseDuration, type Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters, type AdapterRegistry } from './adapters/registry.js';
import type { DatabaseConfig } from './adapters/db.js';
import { MobileAdapter, type MobileConfig } from './adapters/mobile.js';
import type { SmsConfig } from './adapters/sms.js';
import { callbackProtocol, type UssdConfig } from './adapters/ussd.js';
import { WebAdapter, type WebConfig } from './adapters/web.js';
import { EngineError } from './errors.js';
import { Masker } from './mask.js';
import { runNextStep, startRun, stepsInOrder, type RunState } from './runner.js';

export interface ExplorerOptions {
  web: WebConfig;
  databases?: Record<string, DatabaseConfig>;
  /** The USSD application, for earlier USSD steps. */
  ussd?: UssdConfig;
  /** The SMS inbox, for earlier SMS steps. */
  sms?: SmsConfig;
  /** The Appium server and app, for mobile steps. */
  mobile?: MobileConfig;
  env?: Record<string, unknown>;
  /** Test data: the environment's data, plus the first dataset row for flows with rows. */
  data?: Record<string, unknown>;
  secrets?: Record<string, string>;
  missingSecretHint?: (name: string) => string;
  /** Tests: adapters to use instead of the default ones; `web` (and `mobile`, when given) must be among them. */
  adapters?: { registry: AdapterRegistry; web: WebAdapter; mobile?: MobileAdapter };
}

/** A page as the Author is shown it: secret values masked. */
export interface ExploredPage {
  url: string;
  title: string;
  snapshot: string;
}

export interface Exploration {
  /** The page the browser is on before the step; missing when no earlier step opened one or exploring stopped. */
  page?: ExploredPage;
  /** Ids of the steps run for this call, in order. */
  replayed: string[];
  /**
   * True when no earlier step opened a page, so `page` is the environment's start page (web.baseUrl), opened on its
   * own. A page the caller was given explicitly should win over it.
   */
  start?: boolean;
  /** Why the explorer could not reach the step, in plain words. */
  stopped?: string;
}

/** An app screen as the Author is shown it: secret values masked. */
export interface ExploredScreen {
  /** The app in front, such as com.demo.agent. */
  app: string;
  /** One line per element (see outlineScreen). */
  elements: string;
}

export interface MobileExploration {
  /** The screen the app is on before the step; missing when exploring stopped or there is no mobile: section. */
  screen?: ExploredScreen;
  /** Ids of the steps run for this call, in order. */
  replayed: string[];
  /** Why there is no screen, in plain words. */
  stopped?: string;
}

export class FlowExplorer {
  private readonly registry: AdapterRegistry;
  private readonly web: WebAdapter;
  private readonly mobile: MobileAdapter | undefined;
  private readonly masker: Masker;
  private state: RunState | undefined;
  private stopped: string | undefined;

  constructor(private readonly options: ExplorerOptions) {
    if (options.adapters) {
      this.registry = options.adapters.registry;
      this.web = options.adapters.web;
      this.mobile = options.adapters.mobile;
    } else {
      // Exploring never records videos or traces.
      this.web = new WebAdapter({ ...options.web, video: 'off', trace: 'off' });
      this.mobile = options.mobile ? new MobileAdapter(options.mobile, options.secrets ?? {}) : undefined;
      this.registry = createDefaultAdapters({ databases: options.databases ?? {}, secrets: options.secrets ?? {}, ussd: options.ussd, sms: options.sms }).register(this.web);
      if (this.mobile) this.registry.register(this.mobile);
    }
    // Secrets typed into a form can come back in the address, URL-encoded.
    const values = Object.values(options.secrets ?? {});
    this.masker = new Masker([...new Set([...values, ...values.map(encodeURIComponent), ...values.map((v) => encodeURIComponent(v).replace(/%20/g, '+'))])]);
  }

  /**
   * Runs the steps before `stepId` that have not run yet, then returns the page the browser is on. Steps are run at
   * most once: ask for steps in run order. `flow` may change between calls as the Author fills in steps; their order
   * and ids must stay the same.
   */
  async pageBefore(flow: Flow, stepId: string): Promise<Exploration> {
    const { state, replayed } = await this.replayTo(flow, stepId);
    if (this.stopped !== undefined) return { replayed, stopped: this.stopped };
    const current = await this.web.currentPage(state.runId);
    // No earlier step opened a page: show the start page, which the first web step usually begins on.
    const page = current ?? (this.options.web.baseUrl ? await this.web.snapshot(this.options.web.baseUrl) : undefined);
    if (!page) return { replayed };
    return {
      replayed,
      ...(current ? {} : { start: true }),
      page: { url: this.masker.mask(page.url), title: this.masker.mask(page.title), snapshot: this.masker.mask(page.snapshot) },
    };
  }

  /**
   * Runs the steps before `stepId` that have not run yet, like pageBefore, then reads the screen the app is on. When
   * no earlier step used the app, this opens it, as the first mobile step would. Ask for steps in run order.
   */
  async mobileScreenBefore(flow: Flow, stepId: string): Promise<MobileExploration> {
    if (!this.mobile || !this.options.mobile) return { replayed: [], stopped: 'The environment has no mobile: section, so the app could not be opened' };
    const { state, replayed } = await this.replayTo(flow, stepId);
    if (this.stopped !== undefined) return { replayed, stopped: this.stopped };
    const screen = await this.mobile.screenOutline(state.runId, AbortSignal.timeout(120_000));
    if (!screen) return { replayed };
    return { replayed, screen: { app: screen.app, elements: this.masker.mask(screen.elements) } };
  }

  /** Runs the steps before `stepId` that have not run yet; sets `stopped` at a step that cannot run or does not pass. */
  private async replayTo(flow: Flow, stepId: string): Promise<{ state: RunState; replayed: string[] }> {
    const order = stepsInOrder(flow);
    const target = order.findIndex((p) => p.step.id === stepId);
    if (target < 0) throw new EngineError(`No step with id "${stepId}" in flow ${flow.id}`);
    let state = this.state ?? startRun(flow);
    this.state = state;
    if (this.stopped !== undefined) return { state, replayed: [] };
    const replayed: string[] = [];
    while (state.next < target) {
      const planned = order[state.next];
      if (!planned) break;
      if (!isCompiled(planned.step)) {
        this.stopped = `Step "${planned.step.id}" has no channel details yet, so the explorer could not go past it.`;
        break;
      }
      const next = await runNextStep(flow, state, {
        adapters: this.registry,
        env: this.options.env ?? {},
        data: this.options.data ?? {},
        secrets: this.options.secrets ?? {},
        ...(this.options.missingSecretHint ? { missingSecretHint: this.options.missingSecretHint } : {}),
      });
      if (next === null) break;
      state = next.state;
      replayed.push(planned.step.id);
      if (next.result.status !== 'passed') {
        const why = next.result.message ? `: ${next.result.message.split('\n')[0]}` : '';
        this.stopped = `Step "${planned.step.id}" ${next.result.status === 'skipped' ? 'was skipped' : next.result.status === 'failed' ? 'failed' : 'did not run'} while exploring${why}`;
        break;
      }
    }
    this.state = state;
    return { state, replayed };
  }

  /**
   * Dials a USSD code (the environment's service code when none is given) without replying, and returns the first
   * screen with secret values masked, so the Author can choose menu numbers. The session is left open, like a
   * person who dials and walks away.
   */
  async ussdMenu(serviceCode?: string): Promise<{ menu?: { serviceCode: string; screen: string }; reason?: string }> {
    const config = this.options.ussd;
    if (!config) return { reason: 'The environment has no ussd: section, so the USSD menu could not be read' };
    const code = serviceCode && !serviceCode.includes('${') ? serviceCode : config.serviceCode;
    if (!code) return { reason: 'No code to dial: the step has no session and the environment no ussd.serviceCode' };
    if (!config.msisdn) return { reason: 'The environment has no ussd.msisdn to dial from, so the USSD menu could not be read' };
    const answer = await callbackProtocol().send(
      { url: config.url, sessionId: `cw-explore-${randomUUID()}`, serviceCode: code, msisdn: config.msisdn, networkCode: config.networkCode, replies: [] },
      AbortSignal.timeout(parseDuration(config.screenTimeout)),
    );
    return { menu: { serviceCode: code, screen: this.masker.mask(answer.screen) } };
  }

  /** Closes the browser and every connection the explorer opened. Cleanup steps are not run. */
  async close(): Promise<void> {
    try {
      if (this.state) await this.registry.endRun(this.state.runId);
    } finally {
      await this.registry.close();
    }
  }
}
