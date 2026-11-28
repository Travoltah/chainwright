/** Settings for the LLM gateway: the process from environment variables, the routes from an optional YAML file. */
import { createLlmClient, LlmError, PROVIDERS, type LlmClient, type LlmSettings, type LlmTask } from '@chainwright/llm';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { PII_KINDS } from './redaction/detectors.js';
import type { RedactionSettings } from './redaction/redactor.js';
import { BUDGET_PERIODS, type BudgetSettings } from './budgets.js';
import type { AuditSettings } from './audit.js';
import type { CacheSettings } from './cache.js';

export interface GatewayConfig {
  host: string;
  port: number;
  /** Callers send it as `Authorization: Bearer <token>`. */
  token: string;
  /** Path of the gateway file (CW_GATEWAY_CONFIG), when set. */
  configFile?: string;
  /** Where budget usage and the audit log are kept (CW_GATEWAY_DATA_DIR), when set. */
  dataDir?: string;
}

/** Thrown when settings are missing or invalid; lists every problem at once. */
export class GatewayConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The LLM gateway cannot start because of its configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'GatewayConfigError';
  }
}

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string | undefined => {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
};

export const MIN_TOKEN_LENGTH = 24;

export function loadConfig(env: Env): GatewayConfig {
  const problems: string[] = [];
  const port = Number(read(env, 'CW_GATEWAY_PORT') ?? '8090');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push(`CW_GATEWAY_PORT is "${read(env, 'CW_GATEWAY_PORT')}"; set it to a port number.`);
  }
  const token = read(env, 'CW_GATEWAY_TOKEN');
  if (token === undefined) {
    problems.push(`CW_GATEWAY_TOKEN is not set. Set it to at least ${MIN_TOKEN_LENGTH} random characters; callers send the same value.`);
  } else if (token.length < MIN_TOKEN_LENGTH) {
    problems.push(`CW_GATEWAY_TOKEN is too short; use at least ${MIN_TOKEN_LENGTH} random characters.`);
  }
  if (problems.length > 0) throw new GatewayConfigError(problems);
  const config: GatewayConfig = { host: read(env, 'CW_GATEWAY_HOST') ?? '127.0.0.1', port, token: token ?? '' };
  const configFile = read(env, 'CW_GATEWAY_CONFIG');
  if (configFile !== undefined) config.configFile = configFile;
  const dataDir = read(env, 'CW_GATEWAY_DATA_DIR');
  if (dataDir !== undefined) config.dataDir = dataDir;
  return config;
}

export const ROUTE_NAMES = ['default', 'author', 'heal', 'triage'] as const;
export type RouteName = (typeof ROUTE_NAMES)[number];

const RouteSchema = z
  .object({
    provider: z.enum(PROVIDERS),
    model: z.string().min(1).optional(),
    baseUrl: z.string().min(1).optional(),
  })
  .strict();

const RedactionSchema = z
  .object({
    enabled: z.boolean().optional(),
    disable: z.array(z.enum(PII_KINDS)).optional(),
    allow: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** Project slugs, as callers send them in X-Chainwright-Project. */
export const PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ProjectSlug = z.string().regex(PROJECT_PATTERN, 'is not a project slug (letters, digits, ".", "_" and "-")');

const BudgetSchema = z.object({ tokens: z.number().int().positive(), per: z.enum(BUDGET_PERIODS) }).strict();

const BudgetSectionSchema = z
  .object({ default: BudgetSchema.optional(), projects: z.record(ProjectSlug, BudgetSchema).optional() })
  .strict();

const AuditSchema = z
  .object({ enabled: z.boolean().optional(), content: z.boolean().optional(), keepDays: z.number().int().positive().optional() })
  .strict();

const CacheSchema = z
  .object({
    enabled: z.boolean().optional(),
    ttlSeconds: z.number().int().positive().optional(),
    maxEntries: z.number().int().positive().optional(),
  })
  .strict();

const EnvName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'must be the name of an environment variable, such as CW_GATEWAY_TOKEN_PAYMENTS');

const FileSchema = z
  .object({
    redaction: RedactionSchema.optional(),
    budget: BudgetSectionSchema.optional(),
    projectTokens: z.record(ProjectSlug, EnvName).optional(),
    audit: AuditSchema.optional(),
    cache: CacheSchema.optional(),
    routes: z
      .object(Object.fromEntries(ROUTE_NAMES.map((n) => [n, RouteSchema.optional()])) as Record<RouteName, z.ZodOptional<typeof RouteSchema>>)
      .strict()
      .optional(),
  })
  .strict();

export type Route = z.infer<typeof RouteSchema>;

/** The route every task uses unless the file says otherwise. */
export const DEFAULT_ROUTE: Route = { provider: 'claude' };

export interface GatewayFile {
  routes: Partial<Record<RouteName, Route>>;
  redaction: RedactionSettings;
  budget: BudgetSettings;
  /** Project slug to the name of the environment variable holding that project's own token. */
  projectTokens: Record<string, string>;
  audit: AuditSettings;
  cache: CacheSettings;
}

const emptyFile = (): GatewayFile => ({ routes: {}, redaction: {}, budget: {}, projectTokens: {}, audit: {}, cache: {} });

const HINTS: Record<string, string> = {
  redaction: 'Redaction has enabled, disable and allow.',
  budget: 'The budget section has default and projects; each budget has tokens and per (day or month).',
  audit: 'Audit has enabled, content and keepDays.',
  cache: 'Cache has enabled, ttlSeconds and maxEntries.',
  'the top level': 'The file has routes, redaction, budget, projectTokens, audit and cache.',
};

/**
 * The settings in a gateway file (YAML text). Empty or missing: every task to Claude, all redaction on,
 * no budgets, audit as the data directory allows, no cache.
 */
export function parseGatewayFile(text: string | undefined, where = 'the gateway file'): GatewayFile {
  if (text === undefined || text.trim() === '') return emptyFile();
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (e) {
    throw new GatewayConfigError([`${where} is not valid YAML: ${(e as Error).message.split('\n')[0]}`]);
  }
  if (data === null || data === undefined) return emptyFile();
  const parsed = FileSchema.safeParse(data);
  if (!parsed.success) {
    throw new GatewayConfigError(
      parsed.error.issues.map((i) => {
        const path = i.path.join('.') || 'the top level';
        if (i.code === 'unrecognized_keys') {
          const section = path === 'the top level' ? path : (path.split('.')[0] ?? '');
          const hint = HINTS[section] ?? `Routes are ${ROUTE_NAMES.join(', ')}; each has provider, model and baseUrl.`;
          return `${where}: ${path} has unknown key(s) ${i.keys.join(', ')}. ${hint}`;
        }
        if (i.code === 'invalid_key') {
          return `${where}: "${String(i.path.at(-1))}" in ${i.path.slice(0, -1).join('.')} is not a project slug. Use letters, digits, ".", "_" and "-", up to 64 characters.`;
        }
        return `${where}: ${path}: ${i.message.replace(/\.$/, '')}.`;
      }),
    );
  }
  const d = parsed.data;
  const budget: BudgetSettings = {};
  if (d.budget?.default) budget.default = d.budget.default;
  if (d.budget?.projects) budget.projects = d.budget.projects;
  return {
    routes: d.routes ?? {},
    redaction: d.redaction ?? {},
    budget,
    projectTokens: d.projectTokens ?? {},
    audit: d.audit ?? {},
    cache: d.cache ?? {},
  };
}

/**
 * Reads each project's own token from the environment variable the file names. A call made with a project token
 * counts against that project only; the shared CW_GATEWAY_TOKEN may name any project. Returns token → project.
 */
export function resolveProjectTokens(projectTokens: Record<string, string>, env: Env, sharedToken: string): Map<string, string> {
  const problems: string[] = [];
  const byToken = new Map<string, string>();
  for (const [project, name] of Object.entries(projectTokens)) {
    const token = read(env, name);
    if (token === undefined) {
      problems.push(`projectTokens.${project}: ${name} is not set. Set it to at least ${MIN_TOKEN_LENGTH} random characters, or remove the entry.`);
    } else if (token.length < MIN_TOKEN_LENGTH) {
      problems.push(`projectTokens.${project}: ${name} is too short; use at least ${MIN_TOKEN_LENGTH} random characters.`);
    } else if (token === sharedToken || byToken.has(token)) {
      problems.push(`projectTokens.${project}: ${name} has the same value as another token; give every project its own.`);
    } else {
      byToken.set(token, project);
    }
  }
  if (problems.length > 0) throw new GatewayConfigError(problems);
  return byToken;
}

export interface Routing {
  /** The client for a task: its own route, else `default`, else Claude. */
  clientFor(task: LlmTask): LlmClient;
  /** One line per route, for the startup log. */
  describe(): string[];
}

/** Builds one client per route up front, so a route that cannot work stops the gateway at startup. */
export function buildRouting(
  routes: Partial<Record<RouteName, Route>>,
  env: Env,
  make: (settings: LlmSettings, env: Env) => LlmClient = createLlmClient,
): Routing {
  const problems: string[] = [];
  const clients = new Map<RouteName, LlmClient>();
  const settingsOf = new Map<RouteName, Route>();
  for (const name of ROUTE_NAMES) {
    const route = routes[name] ?? (name === 'default' ? DEFAULT_ROUTE : undefined);
    if (!route) continue;
    try {
      clients.set(name, make(route, env));
      settingsOf.set(name, route);
    } catch (e) {
      problems.push(`routes.${name}: ${e instanceof LlmError || e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (problems.length > 0) throw new GatewayConfigError(problems);
  const fallback = clients.get('default') as LlmClient;
  return {
    clientFor: (task) => clients.get(task) ?? fallback,
    describe: () =>
      ROUTE_NAMES.map((name) => {
        const client = clients.get(name);
        if (!client) return `${name}: as default`;
        const where = settingsOf.get(name)?.baseUrl ? ` at ${settingsOf.get(name)?.baseUrl}` : '';
        return `${name}: ${client.provider} ${client.model}${where}`;
      }),
  };
}

/** Warnings about credentials the routes will need, so a missing key shows at startup rather than on first use. */
export function credentialWarnings(routes: Partial<Record<RouteName, Route>>, env: Env): string[] {
  const used = new Set(ROUTE_NAMES.map((n) => (routes[n] ?? (n === 'default' ? DEFAULT_ROUTE : undefined))?.provider).filter(Boolean));
  const warnings: string[] = [];
  if (used.has('claude') && !read(env, 'ANTHROPIC_API_KEY') && !read(env, 'ANTHROPIC_AUTH_TOKEN')) {
    warnings.push('ANTHROPIC_API_KEY is not set, so calls routed to Claude will fail unless an `ant auth login` profile is available.');
  }
  return warnings;
}
