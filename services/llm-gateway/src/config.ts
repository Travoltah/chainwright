/** Settings for the LLM gateway: the process from environment variables, the routes from an optional YAML file. */
import { JSON_MODES, PROVIDERS } from '@chainwright/llm';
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

const EnvName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'must be the name of an environment variable, such as CW_GATEWAY_TOKEN_PAYMENTS');

/** Names of models in the catalogue, e.g. nvidia-nemotron-3.5-super. */
export const MODEL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ModelName = z.string().regex(MODEL_NAME_PATTERN, 'is not a model name (lower-case letters, digits, ".", "_" and "-")');

/** US dollars per million tokens. */
const PriceSchema = z.object({ input: z.number().min(0), output: z.number().min(0) }).strict();

const ModelSchema = z
  .object({
    provider: z.enum(PROVIDERS),
    model: z.string().min(1).optional(),
    baseUrl: z.string().min(1).optional(),
    apiKeyEnv: EnvName.optional(),
    jsonMode: z.enum(JSON_MODES).optional(),
    label: z.string().min(1).optional(),
    /** Heading it is listed under on the dashboard, e.g. "NVIDIA" or "Our GPU box". */
    group: z.string().min(1).max(40).optional(),
    /** Shown beside the model on the dashboard: limits, data use, speed. */
    note: z.string().min(1).max(400).optional(),
    price: PriceSchema.optional(),
  })
  .strict();

/** A route names a model in the catalogue, or describes one inline. */
const RouteSchema = z.union([ModelName, ModelSchema]);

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

/** The embedding model (ADR 0048): any OpenAI-compatible `/embeddings` server. */
const EmbedSchema = z
  .object({
    baseUrl: z.string().min(1),
    model: z.string().min(1),
    apiKeyEnv: EnvName.optional(),
    label: z.string().min(1).optional(),
    /** US dollars per million input tokens. */
    price: z.object({ input: z.number().min(0) }).strict().optional(),
  })
  .strict();

const FileSchema = z
  .object({
    models: z.record(ModelName, ModelSchema).optional(),
    embed: EmbedSchema.optional(),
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

export type Price = z.infer<typeof PriceSchema>;
export type ModelEntry = z.infer<typeof ModelSchema>;
export type Route = z.infer<typeof RouteSchema>;
export type EmbedEntry = z.infer<typeof EmbedSchema>;

export interface GatewayFile {
  /** Models added to (or replacing) the built-in catalogue, by name. */
  models: Record<string, ModelEntry>;
  routes: Partial<Record<RouteName, Route>>;
  redaction: RedactionSettings;
  budget: BudgetSettings;
  /** Project slug to the name of the environment variable holding that project's own token. */
  projectTokens: Record<string, string>;
  audit: AuditSettings;
  cache: CacheSettings;
  /** The embedding model for `/v1/embed`; without it the gateway answers `embed_not_configured`. */
  embed?: EmbedEntry;
}

const emptyFile = (): GatewayFile => ({ models: {}, routes: {}, redaction: {}, budget: {}, projectTokens: {}, audit: {}, cache: {} });

const HINTS: Record<string, string> = {
  redaction: 'Redaction has enabled, disable and allow.',
  budget: 'The budget section has default and projects; each budget has tokens and per (day or month).',
  audit: 'Audit has enabled, content and keepDays.',
  cache: 'Cache has enabled, ttlSeconds and maxEntries.',
  embed: 'Embed has baseUrl, model, apiKeyEnv, label and price (input, US dollars per million tokens).',
  models: 'A model has provider, model, baseUrl, apiKeyEnv, jsonMode, label, group, note and price (input and output, US dollars per million tokens).',
  'the top level': 'The file has models, routes, embed, redaction, budget, projectTokens, audit and cache.',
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
    // A route is a model name or a model; report the problems of the form that was written.
    const flatten = (issues: z.core.$ZodIssue[]): z.core.$ZodIssue[] =>
      issues.flatMap((i) => {
        if (i.code !== 'invalid_union') return [i];
        let value: unknown = data;
        for (const key of i.path) value = (value as Record<PropertyKey, unknown> | undefined)?.[key];
        const branch = i.errors[typeof value === 'object' && value !== null ? 1 : 0] ?? i.errors[0] ?? [];
        return flatten(branch.map((b) => ({ ...b, path: [...i.path, ...b.path] }) as z.core.$ZodIssue));
      });
    throw new GatewayConfigError(
      flatten(parsed.error.issues).map((i) => {
        const path = i.path.join('.') || 'the top level';
        if (i.code === 'unrecognized_keys') {
          const section = path === 'the top level' ? path : (path.split('.')[0] ?? '');
          const hint =
            HINTS[section] ??
            `Routes are ${ROUTE_NAMES.join(', ')}; each names a model from the catalogue, or describes one with provider, model, baseUrl, apiKeyEnv, jsonMode, label and price.`;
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
    models: d.models ?? {},
    routes: d.routes ?? {},
    redaction: d.redaction ?? {},
    budget,
    projectTokens: d.projectTokens ?? {},
    audit: d.audit ?? {},
    cache: d.cache ?? {},
    ...(d.embed ? { embed: d.embed } : {}),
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
