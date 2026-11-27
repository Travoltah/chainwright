/** Settings for the LLM gateway: the process from environment variables, the routes from an optional YAML file. */
import { createLlmClient, LlmError, PROVIDERS, type LlmClient, type LlmSettings, type LlmTask } from '@chainwright/llm';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { PII_KINDS } from './redaction/detectors.js';
import type { RedactionSettings } from './redaction/redactor.js';

export interface GatewayConfig {
  host: string;
  port: number;
  /** Callers send it as `Authorization: Bearer <token>`. */
  token: string;
  /** Path of the routes file (CW_GATEWAY_CONFIG), when set. */
  configFile?: string;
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

const FileSchema = z
  .object({
    redaction: RedactionSchema.optional(),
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
}

/** The routes and redaction settings in a gateway file (YAML text). Empty or missing: every task to Claude, all redaction on. */
export function parseGatewayFile(text: string | undefined, where = 'the gateway file'): GatewayFile {
  if (text === undefined || text.trim() === '') return { routes: {}, redaction: {} };
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (e) {
    throw new GatewayConfigError([`${where} is not valid YAML: ${(e as Error).message.split('\n')[0]}`]);
  }
  if (data === null || data === undefined) return { routes: {}, redaction: {} };
  const parsed = FileSchema.safeParse(data);
  if (!parsed.success) {
    throw new GatewayConfigError(
      parsed.error.issues.map((i) => {
        const path = i.path.join('.') || 'the top level';
        if (i.code === 'unrecognized_keys') {
          const hint = path.startsWith('redaction')
            ? 'Redaction has enabled, disable and allow.'
            : path === 'the top level'
              ? 'The file has routes and redaction.'
              : `Routes are ${ROUTE_NAMES.join(', ')}; each has provider, model and baseUrl.`;
          return `${where}: ${path} has unknown key(s) ${i.keys.join(', ')}. ${hint}`;
        }
        return `${where}: ${path}: ${i.message.replace(/\.$/, '')}.`;
      }),
    );
  }
  return { routes: parsed.data.routes ?? {}, redaction: parsed.data.redaction ?? {} };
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
