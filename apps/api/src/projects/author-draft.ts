/**
 * Runs the AI Author on a flow the studio is editing (build plan slice 4.5, ADR 0027). Nothing is saved: the studio
 * shows the proposals and questions, and saves the text when the person accepts it. With `explore` (slice 6.8b,
 * ADR 0039) the earlier steps run for real in this process, with the chosen environment, so each web step is written
 * against the page it starts on.
 */
import { dirname, resolve } from 'node:path';
import { authorFlow, AuthorError, type StepAuthorResult, type StepCompiler } from '@chainwright/author';
import { chromiumInstalled, FlowExplorer, loadDataset, parseDatabases, parseMobileConfig, parseSmsConfig, parseUssdConfig, parseWebConfig, secretNamesIn, type SecretProvider } from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import { ApiError } from '../errors.js';
import { checkFlowPath, MAX_FLOW_BYTES } from './flow-file.js';

export interface DraftRequest {
  /** Where the flow is (or will be) saved, inside the project folder: datasets are found next to it. */
  file: string;
  content: string;
  /** Steps to compile, by id. Default: every step that has only a plain-English intent. */
  stepIds?: string[];
}

/** What exploring needs: the chosen environment's stored sections and where its secret values come from. */
export interface ExploreSetup {
  environment: { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown; web?: unknown; ussd?: unknown; sms?: unknown; mobile?: unknown };
  secrets: SecretProvider;
}

/** Each exploration opens a browser in the API process; this many may run at the same time. */
export const MAX_EXPLORATIONS = 2;
let exploring = 0;

export interface DraftValues {
  /** Names under env: in the chosen environment. */
  envKeys: string[];
  /** Secret names the chosen environment needs. */
  secretNames: string[];
  /** Database connection names in the chosen environment. */
  connections?: string[];
  /** The chosen environment's USSD defaults (service code and phone number). */
  ussd?: { serviceCode?: string; msisdn?: string };
}

export interface DraftOutcome {
  /** The flow text with every accepted proposal written in. */
  source: string;
  changed: boolean;
  model: string;
  results: StepAuthorResult[];
}

export async function authorDraft(
  folder: string,
  root: string,
  request: DraftRequest,
  values: DraftValues,
  compiler: StepCompiler,
  explore?: ExploreSetup,
): Promise<DraftOutcome> {
  const file = checkFlowPath(request.file);
  if (Buffer.byteLength(request.content, 'utf8') > MAX_FLOW_BYTES) {
    throw new ApiError(413, 'flow_too_large', 'The flow is larger than 1 MB. Split it into smaller flows.');
  }
  const parsed = parseFlow(request.content);
  if (!parsed.flow) {
    const issues = parsed.issues.filter((i) => i.level === 'error').map((i) => ({ field: i.path, message: i.message, line: i.line ?? null }));
    throw new ApiError(400, 'invalid_flow', `Fix the flow's errors before asking the Author: ${issues.map((i) => i.message).join('; ')}.`, { issues });
  }

  // Dataset columns, so the Author can use ${data.<column>}. A dataset that cannot be read is left out here;
  // validating the flow reports it.
  let rows: Record<string, unknown>[] = [];
  if (typeof parsed.flow.data === 'string') {
    rows = await loadDataset(parsed.flow.data, dirname(resolve(folder, file)), { root }).catch(() => []);
  } else if (Array.isArray(parsed.flow.data)) {
    rows = parsed.flow.data as Record<string, unknown>[];
  }
  const dataColumns = typeof parsed.flow.data === 'string' ? [...new Set(rows.flatMap((r) => Object.keys(r)))] : [];

  let explorer: FlowExplorer | undefined;
  if (explore) {
    if (!(await chromiumInstalled())) {
      throw new ApiError(
        503,
        'explore_unavailable',
        'Exploring needs a browser in the API, and this API has none. Use the chainwright/api image, or run "npx playwright install chromium" where the API runs, then try again.',
      );
    }
    if (exploring >= MAX_EXPLORATIONS) {
      throw new ApiError(429, 'explore_busy', `${MAX_EXPLORATIONS} explorations are already running on this API. Try again in a minute, or ask without exploring.`);
    }
    // Only the secrets the environment and the flow name are read; the values stay in this process.
    const names = [...new Set([...values.secretNames, ...secretNamesIn(parsed.flow)])].sort();
    const secrets = await explore.secrets.resolve(names);
    explorer = new FlowExplorer({
      web: parseWebConfig(explore.environment.web),
      databases: parseDatabases(explore.environment.databases),
      ussd: parseUssdConfig(explore.environment.ussd),
      sms: parseSmsConfig(explore.environment.sms),
      mobile: parseMobileConfig(explore.environment.mobile),
      env: explore.environment.env ?? {},
      // The first data row, as `cw author --explore` uses.
      data: { ...(explore.environment.data ?? {}), ...(rows[0] ?? {}) },
      secrets,
      missingSecretHint: (name) => explore.secrets.missingHint(name),
    });
    exploring++;
  }

  try {
    const outcome = await authorFlow(request.content, {
      compiler,
      ...(request.stepIds && request.stepIds.length > 0 ? { stepIds: request.stepIds } : {}),
      available: { envKeys: values.envKeys, secretNames: values.secretNames, dataColumns, connections: values.connections ?? [], ...(values.ussd ? { ussd: values.ussd } : {}) },
      ...(explorer ? { explorer } : {}),
    });
    return { source: outcome.source, changed: outcome.changed, model: compiler.model, results: outcome.results };
  } catch (e) {
    if (e instanceof AuthorError) throw new ApiError(400, 'author_request', e.message);
    throw e;
  } finally {
    if (explorer) {
      exploring--;
      await explorer.close().catch(() => undefined);
    }
  }
}
