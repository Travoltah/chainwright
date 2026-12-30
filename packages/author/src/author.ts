/**
 * The Author: turns plain-English step intents into runnable channel details.
 * Every proposal is validated with the same checks as hand-written steps before it is accepted,
 * and accepted steps are written back into the YAML with comments and formatting elsewhere kept.
 * Documented in docs/guides/ai-author.md.
 */
import { isMap, parse as parseYaml, parseDocument, stringify, type Document, type YAMLMap } from 'yaml';
import {
  collectPaths,
  findTemplates,
  isCompiled,
  parseExpression,
  parseFlow,
  referencedDataKeys,
  type Flow,
  type Phase,
  type Step,
} from '@chainwright/flow-schema';
import { AuthorError, type CompileResult, type StepCompiler } from './compiler.js';
import { buildFeedback, buildStepPrompt, type AvailableValues, type Grounding } from './prompt.js';

export type StepAuthorStatus = 'compiled' | 'needs_info' | 'failed';

export interface StepAuthorResult {
  id: string;
  phase: Phase;
  status: StepAuthorStatus;
  /** The step as written into the file (compiled only). */
  yaml?: string;
  questions: string[];
  notes: string;
  confidence?: number;
  model?: string;
  attempts: number;
  /** Validation errors or the API problem (failed only). */
  errors: string[];
  /** Validation warnings on the accepted step. */
  warnings: string[];
  /** Which page a web step was written against, or why it had none, in plain words (with an explorer). */
  grounding?: string;
}

/** A page the Author can be shown: its address, title and accessibility snapshot. */
export interface PageSnapshot {
  url: string;
  title: string;
  snapshot: string;
}

/**
 * Runs a flow's earlier steps to find the page a web step starts on (ADR 0039). The engine's FlowExplorer is one.
 * Called in run order, with the flow as it is so far.
 */
export interface PageExplorer {
  /** `start` marks a page opened at the environment's base URL because no earlier step opened one. */
  pageBefore(flow: Flow, stepId: string): Promise<{ page?: PageSnapshot; replayed: string[]; stopped?: string; start?: boolean }>;
  /**
   * Dials a USSD code (the environment's service code when none is given) and returns its first screen, so the
   * Author can choose menu numbers. Undefined, with a reason, when the environment names no USSD application.
   */
  ussdMenu?(serviceCode?: string): Promise<{ menu?: { serviceCode: string; screen: string }; reason?: string }>;
  /**
   * Runs the earlier steps like pageBefore, then reads the app screen a mobile step starts on, opening the app when
   * no earlier step did (build plan 19.5b). No screen, with a reason, when the environment has no mobile: section.
   */
  mobileScreenBefore?(flow: Flow, stepId: string): Promise<{ screen?: { app: string; elements: string }; replayed: string[]; stopped?: string }>;
}

export interface AuthorOptions {
  compiler: StepCompiler;
  /** Steps to compile by id. Default: every step that has an intent but no channel details. */
  stepIds?: string[];
  /** Names the steps may use. env keys and data columns usually come from the environment file and dataset. */
  available?: Partial<AvailableValues>;
  /** Grounding per step id, or for all steps under "*". */
  grounding?: Record<string, Grounding>;
  /**
   * Finds the real page before each web step by running the steps before it (ADR 0039). Its page replaces the
   * page in `grounding` for that step; when it has none, the `grounding` page is used.
   */
  explorer?: PageExplorer;
  /** Tries per step, including corrections after validation errors. Default 2. */
  maxAttempts?: number;
  /** Clock for the comment written above compiled steps (tests). */
  now?: () => Date;
  onStep?: (event: { type: 'start'; id: string } | { type: 'end'; result: StepAuthorResult }) => void;
}

export interface AuthorOutcome {
  /** The flow file text with accepted steps written in. Unchanged when nothing compiled. */
  source: string;
  changed: boolean;
  results: StepAuthorResult[];
}

const COMMENT_PREFIX = ' Compiled from the intent by Chainwright Author';
const REVIEW_LINE = ' Review it before relying on it';
/** Fields the model may not change: identity and the tester's own words. */
const KEPT_FIELDS = ['id', 'channel', 'name', 'intent', 'expected'] as const;
/** Fields kept from the original when the proposal leaves them out. */
const INHERITED_FIELDS = ['timeout', 'retry', 'runAlways'] as const;

interface Location {
  phase: Phase;
  index: number;
  step: Step;
}

function locate(flow: Flow): Location[] {
  const out: Location[] = [];
  for (const phase of ['setup', 'steps', 'teardown'] as const) flow[phase].forEach((step, index) => out.push({ phase, index, step }));
  return out;
}

/** Secret names already used anywhere in the flow, so the model can reuse them. */
export function referencedSecretNames(flow: Flow): string[] {
  const names = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      if (!v.includes('${')) return;
      try {
        for (const t of findTemplates(v)) {
          for (const p of collectPaths(parseExpression(t.source))) {
            if (p[0] === 'secrets' && typeof p[1] === 'string') names.add(p[1]);
          }
        }
      } catch {
        // invalid expressions are reported by validation
      }
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  };
  visit([...flow.setup, ...flow.steps, ...flow.teardown]);
  return [...names].sort();
}

/** Builds the step the file will contain: the tester's identity fields and existing checks win. */
export function mergeProposal(original: Step, proposalYaml: string): Record<string, unknown> {
  let proposed: unknown;
  try {
    proposed = parseYaml(proposalYaml);
  } catch (e) {
    throw new ProposalError(`step_yaml is not valid YAML: ${(e as Error).message.split('\n')[0]}`);
  }
  if (!proposed || typeof proposed !== 'object' || Array.isArray(proposed)) {
    throw new ProposalError('step_yaml must be a YAML mapping of step fields');
  }
  const p = { ...(proposed as Record<string, unknown>) };
  for (const k of KEPT_FIELDS) delete p[k];
  const merged: Record<string, unknown> = {};
  for (const k of KEPT_FIELDS) if (original[k] !== undefined) merged[k] = original[k];
  for (const k of INHERITED_FIELDS) if (original[k] !== undefined && p[k] === undefined) merged[k] = original[k];
  Object.assign(merged, p);
  // The tester's own extract and assert entries always survive.
  if (original.extract) merged['extract'] = { ...(isRecord(p['extract']) ? p['extract'] : {}), ...original.extract };
  if (original.assert) merged['assert'] = { ...(isRecord(p['assert']) ? p['assert'] : {}), ...original.assert };
  return merged;
}

class ProposalError extends Error {}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Checks a candidate step inside the whole flow, exactly as `cw validate` would. */
function checkCandidate(doc: Document, loc: Location, candidate: Record<string, unknown>): { errors: string[]; warnings: string[] } {
  const raw = doc.toJS() as Record<string, unknown[]>;
  const list = [...((raw[loc.phase] as unknown[]) ?? [])];
  list[loc.index] = candidate;
  raw[loc.phase] = list;
  const { flow, issues } = parseFlow(stringify(raw));
  const prefix = `${loc.phase}[${loc.index}]`;
  const mine = issues.filter((i) => i.path === prefix || i.path.startsWith(`${prefix}.`) || i.path === '');
  const errors = mine.filter((i) => i.level === 'error').map((i) => `${i.path ? `${i.path}: ` : ''}${i.message}`);
  const warnings = mine.filter((i) => i.level === 'warning').map((i) => i.message);
  if (errors.length === 0 && flow) {
    const step = flow[loc.phase][loc.index];
    if (step && !isCompiled(step)) errors.push(`The step still has no ${step.channel} details, so it cannot run`);
  }
  return { errors, warnings };
}

function writeStep(doc: Document, loc: Location, candidate: Record<string, unknown>, comment: string): void {
  const node = doc.getIn([loc.phase, loc.index], true);
  if (!isMap(node)) throw new AuthorError(`Could not find ${loc.phase}[${loc.index}] in the file`);
  const map = node as YAMLMap;
  for (const [key, value] of Object.entries(candidate)) {
    if (KEPT_FIELDS.includes(key as (typeof KEPT_FIELDS)[number])) continue;
    map.set(key, doc.createNode(value));
  }
  // Keep the tester's own comments; replace an earlier Author comment if the step is compiled again.
  const kept = (map.commentBefore ?? '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith(COMMENT_PREFIX) && !l.startsWith(REVIEW_LINE));
  map.commentBefore = [...kept, ...comment.split('\n')].join('\n');
}

export async function authorFlow(source: string, options: AuthorOptions): Promise<AuthorOutcome> {
  const maxAttempts = options.maxAttempts ?? 2;
  const now = options.now ?? (() => new Date());
  const first = parseFlow(source);
  if (!first.flow) {
    const errors = first.issues.filter((i) => i.level === 'error').map((i) => `line ${i.line ?? '?'}: ${i.message}`);
    throw new AuthorError(`The flow file has errors; fix them first (cw validate):\n${errors.join('\n')}`);
  }

  const all = locate(first.flow);
  let targets: string[];
  if (options.stepIds?.length) {
    for (const id of options.stepIds) {
      const found = all.find((l) => l.step.id === id);
      if (!found) throw new AuthorError(`No step with id "${id}" in this flow`);
      if (!found.step.intent && !found.step.name) throw new AuthorError(`Step "${id}" has no intent or name to compile from`);
    }
    targets = all.filter((l) => options.stepIds?.includes(l.step.id)).map((l) => l.step.id);
  } else {
    targets = all.filter((l) => l.step.intent && !isCompiled(l.step)).map((l) => l.step.id);
  }

  const doc = parseDocument(source);
  const results: StepAuthorResult[] = [];
  let changed = false;

  // In run order, so each step can use values that earlier compiled steps save.
  for (const id of targets) {
    const current = parseFlow(doc.toString()).flow as Flow;
    const loc = locate(current).find((l) => l.step.id === id) as Location;
    options.onStep?.({ type: 'start', id });

    const available: AvailableValues = {
      envKeys: [...(options.available?.envKeys ?? [])].sort(),
      secretNames: [...new Set([...(options.available?.secretNames ?? []), ...referencedSecretNames(current)])].sort(),
      dataColumns: [...new Set([...(options.available?.dataColumns ?? []), ...referencedDataKeys(current)])].sort(),
      connections: [...(options.available?.connections ?? [])].sort(),
      ...(options.available?.ussd ? { ussd: options.available.ussd } : {}),
    };
    let grounding: Grounding = options.grounding?.[id] ?? options.grounding?.['*'] ?? {};
    let groundingNote: string | undefined;
    if (options.explorer && loc.step.channel === 'web') {
      ({ grounding, note: groundingNote } = await explore(options.explorer, current, id, grounding));
    }
    if (options.explorer?.mobileScreenBefore && loc.step.channel === 'mobile') {
      ({ grounding, note: groundingNote } = await exploreMobile(options.explorer, current, id, grounding));
    }
    if (options.explorer?.ussdMenu && loc.step.channel === 'ussd') {
      ({ grounding, note: groundingNote } = await exploreUssd(options.explorer, loc.step.session, grounding));
    }
    const userText = buildStepPrompt({ flow: current, phase: loc.phase, index: loc.index, available, grounding });

    const result: StepAuthorResult = {
      id,
      phase: loc.phase,
      status: 'failed',
      questions: [],
      notes: '',
      attempts: 0,
      errors: [],
      warnings: [],
      ...(groundingNote !== undefined ? { grounding: groundingNote } : {}),
    };
    let previous: CompileResult | undefined;
    let feedback: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      result.attempts = attempt;
      let proposal: CompileResult;
      try {
        proposal = await options.compiler.compile(
          previous && feedback ? { userText, retry: { previous, feedback } } : { userText },
        );
      } catch (e) {
        result.errors = [e instanceof Error ? e.message : String(e)];
        break;
      }
      result.notes = proposal.notes;
      result.confidence = proposal.confidence;
      result.model = proposal.model;

      if (proposal.status === 'needs_info') {
        result.status = 'needs_info';
        result.questions = proposal.questions.length ? proposal.questions : ['The Author needs more detail; make the intent more specific.'];
        result.errors = [];
        break;
      }

      let candidate: Record<string, unknown>;
      let errors: string[];
      let warnings: string[] = [];
      try {
        candidate = mergeProposal(loc.step, proposal.stepYaml);
        ({ errors, warnings } = checkCandidate(doc, loc, candidate));
      } catch (e) {
        if (!(e instanceof ProposalError)) throw e;
        candidate = {};
        errors = [e.message];
      }

      if (errors.length === 0) {
        const comment = `${COMMENT_PREFIX} (${proposal.model}) on ${now().toISOString().slice(0, 10)}, confidence ${proposal.confidence.toFixed(2)}.\n${REVIEW_LINE}.`;
        writeStep(doc, loc, candidate, comment);
        changed = true;
        const { id: _id, channel: _channel, ...shown } = candidate;
        result.status = 'compiled';
        result.yaml = stringify(shown).trimEnd();
        result.errors = [];
        result.warnings = warnings;
        break;
      }
      result.errors = errors;
      previous = proposal;
      feedback = buildFeedback(errors);
    }

    results.push(result);
    options.onStep?.({ type: 'end', result });
  }

  return { source: changed ? doc.toString() : source, changed, results };
}

/** Dials the USSD code for a USSD step and gives the Author its first screen. */
async function exploreUssd(explorer: PageExplorer, session: string | undefined, given: Grounding): Promise<{ grounding: Grounding; note: string }> {
  const fallback = ' No menu was available, so menu numbers are guesses.';
  try {
    const found = await explorer.ussdMenu?.(session);
    if (found?.menu) {
      return { grounding: { ...given, ussdMenu: found.menu }, note: `Written against the ${found.menu.serviceCode} menu, read by dialling it.` };
    }
    return { grounding: given, note: `${(found?.reason ?? 'No USSD menu could be read.').trim().replace(/([^.])$/, '$1.')}${fallback}` };
  } catch (e) {
    return { grounding: given, note: `Dialling the USSD menu failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}.${fallback}` };
  }
}

/** Asks the explorer for the app screen a mobile step starts on. */
async function exploreMobile(explorer: PageExplorer, flow: Flow, id: string, given: Grounding): Promise<{ grounding: Grounding; note: string }> {
  const fallback = ' No app screen was available, so element names are guesses.';
  try {
    const found = await explorer.mobileScreenBefore?.(flow, id);
    if (found?.screen) {
      const ran = found.replayed.length > 0 ? ` after running ${found.replayed.join(', ')}` : '';
      const reachedBy = found.replayed.length > 0 ? 'the app reached this screen by running the earlier steps of this flow' : 'the app as it opens, since no earlier step used it';
      return { grounding: { ...given, mobileScreen: { ...found.screen, reachedBy } }, note: `Written against the ${found.screen.app || 'app'} screen${ran}.` };
    }
    return { grounding: given, note: `${(found?.stopped ?? 'No app screen could be read.').trim().replace(/([^.])$/, '$1.')}${fallback}` };
  } catch (e) {
    return { grounding: given, note: `Exploring the app failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}.${fallback}` };
  }
}

/** Asks the explorer for the page before a web step; its page wins, else the given page is kept. */
async function explore(explorer: PageExplorer, flow: Flow, id: string, given: Grounding): Promise<{ grounding: Grounding; note: string }> {
  const fallback = given.page ? ` Used the page given instead (${given.page.url}).` : ' No page was available, so element names are guesses.';
  try {
    const found = await explorer.pageBefore(flow, id);
    if (found.page && found.start) {
      // The page given explicitly (cw author --page) is more specific than the start page.
      if (given.page) return { grounding: given, note: `No earlier step opened a page. Used the page given instead (${given.page.url}).` };
      return {
        grounding: { ...given, page: { ...found.page, reachedBy: "no earlier step opened a page, so this is the environment's start page (web.baseUrl)" } },
        note: `No earlier step opened a page, so it was written against the start page, ${found.page.url}.`,
      };
    }
    if (found.page) {
      const ran = found.replayed.length > 0 ? ` after running ${found.replayed.join(', ')}` : '';
      return {
        grounding: { ...given, page: { ...found.page, reachedBy: 'the browser reached this page by running the earlier steps of this flow' } },
        note: `Written against ${found.page.url}${ran}.`,
      };
    }
    if (found.stopped) return { grounding: given, note: `${found.stopped.trim().replace(/([^.])$/, '$1.')}${fallback}` };
    return { grounding: given, note: `No earlier step opened a page.${fallback}` };
  } catch (e) {
    return { grounding: given, note: `Exploring failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}.${fallback}` };
  }
}
