/**
 * Seeds the end-to-end demo into a running Chainwright stack (build plan slice 7.1b): writes the demo's secret
 * files when they are missing, and creates (or brings up to date) the "demo" project and its "stack" environment
 * through Chainwright's API. Running it again changes nothing that is already right. See seed-main.ts for the
 * command and docs/guides/demo.md for the walkthrough.
 */
import { randomBytes } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEMO_JIRA_EMAIL, DEMO_JIRA_PROJECT } from './jira.js';

export const DEMO_PROJECT = { slug: 'demo', name: 'Demo Money', flowsPath: 'demo/flows' } as const;
export const DEMO_ENVIRONMENT = 'stack';

/**
 * The secrets the demo needs, in deploy/compose/secrets/. The PIN must be 1357, customer 254700000001's PIN in
 * Demo Money's made-up data; the others are random. The telco_sim_* secrets are Telco Sim's inbox token and SMPP
 * password (ADR 0045).
 */
export const DEMO_SECRETS: Readonly<Record<string, () => string>> = {
  demo_money_token: () => randomBytes(24).toString('base64url'),
  demo_agent_password: () => randomBytes(18).toString('base64url'),
  demo_money_reader_password: () => randomBytes(18).toString('base64url'),
  demo_pin: () => '1357',
  demo_jira_token: () => randomBytes(24).toString('base64url'),
  telco_sim_token: () => randomBytes(24).toString('base64url'),
  // SMPP 3.4 passwords are at most 8 characters.
  telco_sim_smpp_password: () => randomBytes(6).toString('base64url'),
};

/** Where the API reaches Demo Jira inside Docker Compose (CW_JIRA_HTTP_HOSTS lets it use plain HTTP). */
export const DEMO_JIRA_SITE = 'http://demo-jira:8071';

/** Secret names the flows use directly (the reader password is named by the environment's database). */
const FLOW_SECRETS = ['demo_money_token', 'demo_agent_password', 'demo_pin'];

/** Writes each demo secret that has no file yet, and returns the names written. Existing files are kept. */
export async function writeMissingSecrets(dir: string): Promise<string[]> {
  const written: string[] = [];
  for (const [name, value] of Object.entries(DEMO_SECRETS)) {
    const file = join(dir, name);
    try {
      await access(file);
      continue;
    } catch {
      // Missing: write it below.
    }
    await writeFile(file, value(), { mode: 0o600, flag: 'wx' });
    written.push(name);
  }
  return written;
}

export interface SeedApiOptions {
  /** Chainwright's API, for example http://127.0.0.1:3000. */
  apiUrl: string;
  /** An all-projects token with the Admin role or higher (creating projects needs one). */
  token: string;
  /** The environment file to store as "stack" (examples/demo/env/stack.yaml). */
  environmentFile: string;
}

export interface SeedApiResult {
  project: 'created' | 'updated';
  environment: 'created' | 'updated';
  /** `linked` to Demo Jira, or `kept`: the project is linked to another Jira site, which is left as it is. */
  jira: 'linked' | 'kept';
}

/** An answer from Chainwright's API that the seed cannot carry on from, with the API's own message. */
export class SeedError extends Error {}

/** Creates the demo project and its environment, or brings them up to date. */
export async function seedApi(options: SeedApiOptions): Promise<SeedApiResult> {
  const base = options.apiUrl.replace(/\/+$/, '');
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${options.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new SeedError(`Cannot reach Chainwright's API at ${base}. Start the stack (docs/operations/docker-compose.md), or set CW_API_URL.`);
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    if (res.status === 401 || res.status === 403) {
      throw new SeedError(`Chainwright's API refused the token (${res.status}: ${apiMessage(parsed)}). Use an all-projects token with the Admin role or higher.`);
    }
    return { status: res.status, body: parsed };
  };
  const expect = (r: { status: number; body: unknown }, ok: number[], what: string): void => {
    if (!ok.includes(r.status)) throw new SeedError(`Could not ${what} (${r.status}): ${apiMessage(r.body)}`);
  };

  const current = await call('GET', `/v1/projects/${DEMO_PROJECT.slug}`);
  let project: SeedApiResult['project'];
  if (current.status === 404) {
    expect(await call('POST', '/v1/projects', DEMO_PROJECT), [201], 'create the demo project');
    project = 'created';
  } else {
    expect(current, [200], 'read the demo project');
    expect(
      await call('PATCH', `/v1/projects/${DEMO_PROJECT.slug}`, { name: DEMO_PROJECT.name, flowsPath: DEMO_PROJECT.flowsPath }),
      [200],
      'update the demo project',
    );
    project = 'updated';
  }

  const file = parse(await readFile(options.environmentFile, 'utf8')) as Record<string, unknown> | null;
  const put = await call('PUT', `/v1/projects/${DEMO_PROJECT.slug}/environments/${DEMO_ENVIRONMENT}`, { ...file, secrets: FLOW_SECRETS });
  expect(put, [200, 201], `store the "${DEMO_ENVIRONMENT}" environment`);

  // File failed runs in Demo Jira, unless someone linked the project to a real Jira site.
  const link = await call('GET', `/v1/projects/${DEMO_PROJECT.slug}/jira`);
  if (link.status !== 404) expect(link, [200], "read the demo project's Jira link");
  const site = (link.body as { site?: unknown } | undefined)?.site;
  let jira: SeedApiResult['jira'] = 'kept';
  if (link.status === 404 || site === DEMO_JIRA_SITE) {
    expect(
      await call('PUT', `/v1/projects/${DEMO_PROJECT.slug}/jira`, {
        site: DEMO_JIRA_SITE,
        projectKey: DEMO_JIRA_PROJECT,
        email: DEMO_JIRA_EMAIL,
        tokenSecret: 'demo_jira_token',
        labels: ['demo'],
      }),
      [200],
      'link the demo project to Demo Jira',
    );
    jira = 'linked';
  }
  return { project, environment: put.status === 201 ? 'created' : 'updated', jira };
}

function apiMessage(body: unknown): string {
  const message = (body as { error?: { message?: unknown } } | undefined)?.error?.message;
  return typeof message === 'string' ? message : typeof body === 'string' && body ? body.slice(0, 200) : 'no message';
}
