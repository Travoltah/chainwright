/**
 * The model catalogue and routing (ADR 0021, ADR 0024). Built-in models plus any in the gateway file's `models:`.
 * Each route (default, author, heal, triage) uses one model; the dashboard can change a route while the gateway
 * runs, and the choice is saved so it survives a restart.
 */
import { createLlmClient, LlmError, type LlmClient, type LlmSettings, type LlmTask } from '@chainwright/llm';
import { GatewayConfigError, ROUTE_NAMES, type ModelEntry, type Price, type Route, type RouteName } from './config.js';

type Env = Record<string, string | undefined>;

/**
 * Models offered out of the box. Prices are US dollars per million tokens, as published when this was written;
 * override them under `models:` in the gateway file when they change.
 */
export const BUILTIN_MODELS: Record<string, ModelEntry> = {
  'claude-opus-5-5': { provider: 'claude', model: 'claude-opus-5-5', label: 'Claude Opus 5.5', price: { input: 4, output: 20 } },
  'claude-sonnet-5-5': { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', price: { input: 2, output: 10 } },
  'claude-haiku-5-5': { provider: 'claude', model: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', price: { input: 0.1, output: 0.5 } },
  // NVIDIA's hosted API catalogue (build.nvidia.com) is free for development, rate-limited. Its models are
  // retired from time to time (openai/gpt-oss-120b went on 2026-09-03); add a replacement under `models:`.
  'nvidia-nemotron-3.5-super': {
    provider: 'openai-compatible',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    apiKeyEnv: 'NVIDIA_API_KEY',
    label: 'Nemotron 3.5 Super on NVIDIA',
    price: { input: 0, output: 0 },
  },
};

/** The model the default route uses unless the file or the dashboard says otherwise. */
export const DEFAULT_MODEL = 'claude-opus-5-5';

/** What it costs, in US dollars, to use these tokens at this price. */
export function costOf(price: Price | undefined, inputTokens: number, outputTokens: number): number | undefined {
  if (!price) return undefined;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

export interface ModelInfo {
  name: string;
  label: string;
  provider: string;
  model: string;
  baseUrl?: string;
  price?: Price;
  /** The environment variable holding its key, when it needs one. */
  keyEnv?: string;
  /** False when the key it needs is not set on the gateway. */
  available: boolean;
  builtIn: boolean;
}

export interface RouteChoice {
  /** The catalogue name of the model answering. */
  name: string;
  client: LlmClient;
  price?: Price;
}

/** What the server needs: a client per task. Tests pass simple objects. */
export interface Routing {
  clientFor(task: LlmTask): LlmClient;
  /** One line per route, for the startup log. */
  describe(): string[];
  /** The model behind a task, with its price. Optional so simple test routings still work. */
  routeFor?(task: LlmTask): RouteChoice;
}

/** Routing that can list models and change routes (the dashboard). */
export interface ModelRouting extends Routing {
  routeFor(task: LlmTask): RouteChoice;
  models(): ModelInfo[];
  /** The model each route uses; null means "as default". */
  routes(): Record<RouteName, string | null>;
  /** Changes a route. null sends a task route back to the default. Throws ModelChoiceError for an unknown model. */
  select(route: RouteName, model: string | null): Record<RouteName, string | null>;
}

export class ModelChoiceError extends Error {
  override name = 'ModelChoiceError';
}

export function isModelRouting(r: Routing): r is ModelRouting {
  return typeof (r as Partial<ModelRouting>).select === 'function';
}

function keyEnvOf(entry: ModelEntry): string | undefined {
  if (entry.provider === 'claude') return 'ANTHROPIC_API_KEY';
  return entry.apiKeyEnv;
}

function hasKey(entry: ModelEntry, env: Env): boolean {
  const set = (name: string): boolean => (env[name]?.trim() ?? '') !== '';
  if (entry.provider === 'claude') return set('ANTHROPIC_API_KEY') || set('ANTHROPIC_AUTH_TOKEN');
  return entry.apiKeyEnv ? set(entry.apiKeyEnv) : true;
}

function settingsOf(entry: ModelEntry): LlmSettings {
  return {
    provider: entry.provider,
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
    ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
    ...(entry.jsonMode ? { jsonMode: entry.jsonMode } : {}),
  };
}

export interface RoutingOptions {
  /** Models from the gateway file, added to the built-in ones. */
  models?: Record<string, ModelEntry>;
  /** Choices saved from the dashboard; they win over the file. Unknown models are skipped with a warning. */
  selected?: Partial<Record<RouteName, string | null>>;
  /** Called after the dashboard changes a route, to save the choices. */
  onChange?: (routes: Record<RouteName, string | null>) => void;
  make?: (settings: LlmSettings, env: Env) => LlmClient;
}

/** Builds every model's client up front, so a model that cannot work stops the gateway at startup. */
export function buildRouting(routes: Partial<Record<RouteName, Route>>, env: Env, options: RoutingOptions = {}): ModelRouting & { warnings: string[] } {
  const make = options.make ?? createLlmClient;
  const problems: string[] = [];
  const warnings: string[] = [];
  const catalogue = new Map<string, { entry: ModelEntry; builtIn: boolean }>();
  for (const [name, entry] of Object.entries(BUILTIN_MODELS)) catalogue.set(name, { entry, builtIn: true });
  for (const [name, entry] of Object.entries(options.models ?? {})) catalogue.set(name, { entry, builtIn: false });

  // Routes written inline become catalogue entries named after the route.
  const assigned = new Map<RouteName, string>();
  for (const route of ROUTE_NAMES) {
    const r = routes[route];
    if (r === undefined) continue;
    if (typeof r === 'string') {
      if (!catalogue.has(r)) problems.push(`routes.${route}: there is no model named "${r}". Known models: ${[...catalogue.keys()].join(', ')}.`);
      else assigned.set(route, r);
    } else {
      const name = `${route}-route`;
      catalogue.set(name, { entry: { ...r, label: r.label ?? `${r.provider} ${r.model ?? ''}`.trim() }, builtIn: false });
      assigned.set(route, name);
    }
  }
  if (!assigned.has('default')) assigned.set('default', DEFAULT_MODEL);

  const clients = new Map<string, LlmClient>();
  for (const [name, { entry }] of catalogue) {
    try {
      clients.set(name, make(settingsOf(entry), env));
    } catch (e) {
      const where = name.endsWith('-route') ? `routes.${name.slice(0, -6)}` : `models.${name}`;
      problems.push(`${where}: ${e instanceof LlmError || e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (problems.length > 0) throw new GatewayConfigError(problems);

  for (const route of ROUTE_NAMES) {
    const choice = options.selected?.[route];
    if (choice === undefined) continue;
    if (choice === null) {
      if (route !== 'default') assigned.delete(route);
    } else if (catalogue.has(choice)) {
      assigned.set(route, choice);
    } else {
      warnings.push(`A saved choice sends ${route} to "${choice}", which is no longer in the catalogue; using the gateway file instead.`);
    }
  }

  const nameFor = (task: LlmTask | RouteName): string => assigned.get(task as RouteName) ?? (assigned.get('default') as string);
  const routesNow = (): Record<RouteName, string | null> =>
    Object.fromEntries(ROUTE_NAMES.map((r) => [r, assigned.get(r) ?? null])) as Record<RouteName, string | null>;
  const routeFor = (task: LlmTask): RouteChoice => {
    const name = nameFor(task);
    const price = catalogue.get(name)?.entry.price;
    return { name, client: clients.get(name) as LlmClient, ...(price ? { price } : {}) };
  };

  return {
    warnings,
    routeFor,
    clientFor: (task) => routeFor(task).client,
    routes: routesNow,
    models: () =>
      [...catalogue].map(([name, { entry, builtIn }]) => {
        const keyEnv = keyEnvOf(entry);
        const client = clients.get(name) as LlmClient;
        return {
          name,
          label: entry.label ?? name,
          provider: entry.provider,
          model: client.model,
          ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
          ...(entry.price ? { price: entry.price } : {}),
          ...(keyEnv ? { keyEnv } : {}),
          available: hasKey(entry, env),
          builtIn,
        };
      }),
    select(route, model) {
      if (!(ROUTE_NAMES as readonly string[]).includes(route)) {
        throw new ModelChoiceError(`There is no route "${route}". Routes are ${ROUTE_NAMES.join(', ')}.`);
      }
      if (model === null) {
        if (route === 'default') throw new ModelChoiceError('The default route needs a model; choose one instead of clearing it.');
        assigned.delete(route);
      } else {
        if (!catalogue.has(model)) throw new ModelChoiceError(`There is no model named "${model}". Choose one of: ${[...catalogue.keys()].join(', ')}.`);
        assigned.set(route, model);
      }
      const now = routesNow();
      options.onChange?.(now);
      return now;
    },
    describe: () =>
      ROUTE_NAMES.map((route) => {
        const name = assigned.get(route);
        if (!name) return `${route}: as default`;
        const entry = catalogue.get(name)?.entry;
        const client = clients.get(name) as LlmClient;
        const where = entry?.baseUrl ? ` at ${entry.baseUrl}` : '';
        return `${route}: ${name} (${client.provider} ${client.model}${where})`;
      }),
  };
}

/** Warnings about keys the current routes need, so a missing key shows at startup rather than on first use. */
export function credentialWarnings(routing: ModelRouting): string[] {
  const byName = new Map(routing.models().map((m) => [m.name, m]));
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [route, name] of Object.entries(routing.routes())) {
    const m = name ? byName.get(name) : undefined;
    if (!m || m.available || seen.has(m.name)) continue;
    seen.add(m.name);
    warnings.push(
      m.provider === 'claude'
        ? `ANTHROPIC_API_KEY is not set, so calls routed to ${m.name} (${route}) will fail unless an \`ant auth login\` profile is available.`
        : `${m.keyEnv} is not set, so calls routed to ${m.name} (${route}) will fail. Set it on the gateway.`,
    );
  }
  return warnings;
}
