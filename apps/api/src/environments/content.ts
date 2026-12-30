/**
 * What an environment holds: the env:, data:, databases:, web:, ussd:, sms:, mobile: and perf: sections of an `--env-file`, plus the
 * names of the secrets it needs. Secret values are refused (build plan slice 1.5, ADR 0016).
 */
import { parseDatabases, parseMobileConfig, parsePerfConfig, parseSmsConfig, parseUssdConfig, parseWebConfig, type MobileConfig, type SmsConfig } from '@chainwright/engine';
import { isSecretKey, SECRET_NAME, suggestSecretName } from '@chainwright/flow-schema';
import { z } from 'zod';
import type { FieldIssue } from '../validation.js';

const Section = z.record(z.string(), z.unknown(), { message: 'must be a map of names to values' });

/** Request body for `PUT /v1/projects/:projectId/environments/:name`. */
export const EnvironmentBody = z.strictObject(
  {
    env: Section.optional(),
    data: Section.optional(),
    databases: Section.optional(),
    web: Section.optional(),
    /** The USSD application for USSD steps (ADR 0044). */
    ussd: Section.optional(),
    sms: Section.optional(),
    /** The Appium server and the app for mobile steps (ADR 0061). */
    mobile: Section.optional(),
    /** The hosts load tests may call, and their limits (ADR 0063). */
    perf: Section.optional(),
    /** Names of the secrets this environment needs, for example `login_pin`. Never the values. */
    secrets: z
      .array(z.string().regex(SECRET_NAME, 'secret names use lowercase letters, digits and underscores, for example login_pin'))
      .max(200)
      .optional(),
  },
  { message: 'An environment has env, data, databases, web, ussd, sms, mobile, perf and secrets sections only' },
);
export type EnvironmentBody = z.infer<typeof EnvironmentBody>;

/** The sections stored in `environments.config`. */
export type EnvironmentConfig = Pick<EnvironmentBody, 'env' | 'data' | 'databases' | 'web' | 'ussd' | 'sms' | 'mobile' | 'perf'>;

export const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/** Keys whose value names a secret (passwordSecret: core_db_password), checked as a name instead of a value. */
const SECRET_NAME_KEYS = new Set(['passwordSecret', 'tokenSecret']);

const SECRET_VALUES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\bcwt_[A-Za-z0-9_-]{20,}/, 'a Chainwright API token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/, 'an Anthropic API key'],
  [/\bsk-[A-Za-z0-9]{20,}/, 'an API key'],
  [/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/, 'a JSON Web Token'],
  [/^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i, 'a URL with a password in it'],
];

export { isSecretKey, suggestSecretName };

function advice(name: string): string {
  return (
    `Remove the value, store it as a secret (CW_SECRET_${name.toUpperCase()} when running locally), ` +
    `add "${name}" to secrets, and use \${secrets.${name}} in your flows.`
  );
}

function scan(value: unknown, path: string[], key: string, out: FieldIssue[]): void {
  const field = path.join('.');
  if (Array.isArray(value)) {
    value.forEach((v, i) => scan(v, [...path, String(i)], key, out));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) scan(v, [...path, k], k, out);
    return;
  }
  if (typeof value === 'string') {
    const placeholder = /^\$\{\s*secrets\.([A-Za-z0-9_]+)\s*\}$/.exec(value.trim());
    if (placeholder) {
      out.push({
        field,
        message:
          `${field} is "${value}", but values in an environment are not filled in from secrets. ` +
          `Remove it, add "${placeholder[1]}" to secrets, and use \${secrets.${placeholder[1]}} directly in your flows.`,
      });
      return;
    }
    const match = SECRET_VALUES.find(([pattern]) => pattern.test(value));
    if (match) {
      out.push({ field, message: `${field} looks like it contains ${match[1]}. ${advice(suggestSecretName(key))}` });
      return;
    }
  }
  // Keys such as sms.tokenSecret hold the name of a secret, not its value.
  if (SECRET_NAME_KEYS.has(key) && typeof value === 'string' && /^[a-z0-9_]+$/.test(value)) return;
  const filled = (typeof value === 'string' && value.length > 0) || typeof value === 'number';
  if (filled && isSecretKey(key)) {
    out.push({ field, message: `${field} looks like a secret value. ${advice(suggestSecretName(key))}` });
  }
}

/** Every place where the environment holds a secret value instead of a secret name. */
export function findSecretValues(body: EnvironmentConfig): FieldIssue[] {
  const out: FieldIssue[] = [];
  for (const section of ['env', 'data', 'web', 'ussd', 'sms', 'mobile', 'perf'] as const) {
    const content = body[section];
    if (content) scan(content, [section], section, out);
  }
  for (const [name, settings] of Object.entries(body.databases ?? {})) {
    if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) continue;
    for (const [k, v] of Object.entries(settings)) {
      if (k === 'passwordSecret') continue;
      if (k === 'password') {
        const suggested = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_db_password`;
        out.push({
          field: `databases.${name}.password`,
          message:
            `databases.${name}.password: do not put the password here. Store it as a secret, add its name to secrets, ` +
            `and set passwordSecret to that name, for example "${suggested}".`,
        });
        continue;
      }
      scan(v, ['databases', name, k], k, out);
    }
  }
  return out;
}

export interface CheckedEnvironment {
  config: EnvironmentConfig;
  secretNames: string[];
}

export type EnvironmentCheck =
  | { ok: true; value: CheckedEnvironment }
  | { ok: false; code: 'secret_value' | 'invalid_environment'; issues: FieldIssue[] };

/**
 * Checks an environment the way `cw run --env-file` would read it, after refusing secret values.
 * Stores the sections as written (defaults are applied when a run reads them).
 */
export function checkEnvironment(body: EnvironmentBody): EnvironmentCheck {
  const config: EnvironmentConfig = {};
  for (const section of ['env', 'data', 'databases', 'web', 'ussd', 'sms', 'mobile', 'perf'] as const) {
    const content = body[section];
    if (content !== undefined) config[section] = content;
  }

  const secretValues = findSecretValues(config);
  if (secretValues.length > 0) return { ok: false, code: 'secret_value', issues: secretValues };

  const issues: FieldIssue[] = [];
  let databases: ReturnType<typeof parseDatabases> = {};
  try {
    databases = parseDatabases(config.databases);
  } catch (e) {
    issues.push({ field: 'databases', message: (e as Error).message });
  }
  try {
    parseWebConfig(config.web);
  } catch (e) {
    issues.push({ field: 'web', message: (e as Error).message });
  }
  try {
    parseUssdConfig(config.ussd);
  } catch (e) {
    issues.push({ field: 'ussd', message: (e as Error).message });
  }
  let sms: SmsConfig | undefined;
  try {
    sms = parseSmsConfig(config.sms);
  } catch (e) {
    issues.push({ field: 'sms', message: (e as Error).message });
  }
  let mobile: MobileConfig | undefined;
  try {
    mobile = parseMobileConfig(config.mobile);
  } catch (e) {
    issues.push({ field: 'mobile', message: (e as Error).message });
  }
  try {
    parsePerfConfig(config.perf);
    // The k6 program runs on the worker, so the worker chooses it (CW_K6), not whoever edits the environment.
    if (config.perf && 'k6' in config.perf) {
      issues.push({ field: 'perf.k6', message: 'perf.k6 is not set in an environment here: the workers that run load tests choose their k6 program (CW_K6). Remove it.' });
    }
  } catch (e) {
    issues.push({ field: 'perf', message: (e as Error).message });
  }
  if (issues.length > 0) return { ok: false, code: 'invalid_environment', issues };

  const names = new Set(body.secrets ?? []);
  for (const settings of Object.values(databases)) if (settings.passwordSecret) names.add(settings.passwordSecret);
  if (sms?.tokenSecret) names.add(sms.tokenSecret);
  if (mobile?.passwordSecret) names.add(mobile.passwordSecret);
  return { ok: true, value: { config, secretNames: [...names].sort() } };
}
