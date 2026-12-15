import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { DEMO_SECRETS, SeedError, seedApi, writeMissingSecrets } from './seed.js';

const STACK_ENV = fileURLToPath(new URL('../../../examples/demo/env/stack.yaml', import.meta.url));

describe('writeMissingSecrets', () => {
  let dir = '';
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-demo-secrets-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes every missing secret, keeps existing ones, and uses the made-up customer PIN', async () => {
    await writeFile(join(dir, 'demo_money_token'), 'kept-token');
    const written = await writeMissingSecrets(dir);
    assert.deepEqual(written.sort(), ['demo_agent_password', 'demo_jira_token', 'demo_money_reader_password', 'demo_pin', 'telco_sim_smpp_password', 'telco_sim_token']);
    assert.equal(await readFile(join(dir, 'demo_money_token'), 'utf8'), 'kept-token');
    assert.equal(await readFile(join(dir, 'demo_pin'), 'utf8'), '1357');
    const password = await readFile(join(dir, 'demo_agent_password'), 'utf8');
    assert.match(password, /^[A-Za-z0-9_-]{24}$/, 'a random value with no line break');
    assert.ok((await stat(join(dir, 'demo_agent_password'))).isFile());
    assert.deepEqual(await writeMissingSecrets(dir), [], 'a second run writes nothing');
    assert.equal(await readFile(join(dir, 'demo_agent_password'), 'utf8'), password);
    assert.match(await readFile(join(dir, 'telco_sim_smpp_password'), 'utf8'), /^[A-Za-z0-9_-]{8}$/, 'SMPP passwords are at most 8 characters');
    assert.deepEqual(Object.keys(DEMO_SECRETS).sort(), [
      'demo_agent_password',
      'demo_jira_token',
      'demo_money_reader_password',
      'demo_money_token',
      'demo_pin',
      'telco_sim_smpp_password',
      'telco_sim_token',
    ]);
  });
});

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}

describe('seedApi against a stand-in for the API', () => {
  let server: Server;
  let url = '';
  const seen: Seen[] = [];
  let projectExists = false;
  let environmentExists = false;
  let refuse = false;
  /** The Jira site the project is linked to, if any. */
  let jiraSite: string | undefined;

  before(async () => {
    server = createServer((req: IncomingMessage, res) => {
      let text = '';
      req.on('data', (c: Buffer) => (text += c.toString()));
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: text ? JSON.parse(text) : undefined });
        const answer = (status: number, body: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        };
        if (refuse) return answer(403, { error: { code: 'forbidden', message: 'Your role is too low.' } });
        if (req.method === 'GET' && req.url === '/v1/projects/demo') {
          return projectExists ? answer(200, { slug: 'demo' }) : answer(404, { error: { code: 'project_not_found', message: 'No project "demo".' } });
        }
        if (req.method === 'POST' && req.url === '/v1/projects') {
          projectExists = true;
          return answer(201, { slug: 'demo' });
        }
        if (req.method === 'PATCH' && req.url === '/v1/projects/demo') return answer(200, { slug: 'demo' });
        if (req.method === 'PUT' && req.url === '/v1/projects/demo/environments/stack') {
          const status = environmentExists ? 200 : 201;
          environmentExists = true;
          return answer(status, { name: 'stack' });
        }
        if (req.method === 'GET' && req.url === '/v1/projects/demo/jira') {
          return jiraSite ? answer(200, { site: jiraSite }) : answer(404, { error: { code: 'no_jira', message: 'Not linked.' } });
        }
        if (req.method === 'PUT' && req.url === '/v1/projects/demo/jira') {
          jiraSite = (JSON.parse(text) as { site: string }).site;
          return answer(200, { site: jiraSite });
        }
        return answer(404, { error: { code: 'not_found', message: 'No such path.' } });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(() => {
    server.close();
  });

  it('creates the project and the stack environment, then brings them up to date on a second run', async () => {
    const first = await seedApi({ apiUrl: url, token: 'cwt_test', environmentFile: STACK_ENV });
    assert.deepEqual(first, { project: 'created', environment: 'created', jira: 'linked' });
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      ['GET /v1/projects/demo', 'POST /v1/projects', 'PUT /v1/projects/demo/environments/stack', 'GET /v1/projects/demo/jira', 'PUT /v1/projects/demo/jira'],
    );
    assert.deepEqual(seen[4]?.body, {
      site: 'http://demo-jira:8071',
      projectKey: 'DM',
      email: 'chainwright@demo-money.example',
      tokenSecret: 'demo_jira_token',
      labels: ['demo'],
    });
    assert.ok(seen.every((s) => s.auth === 'Bearer cwt_test'));
    assert.deepEqual(seen[1]?.body, { slug: 'demo', name: 'Demo Money', flowsPath: 'demo/flows' });
    const environment = seen[2]?.body as { env: unknown; web: unknown; ussd: unknown; databases: Record<string, Record<string, unknown>>; secrets: string[] };
    assert.deepEqual(environment.env, { demoMoney: 'http://demo-money:8070' });
    assert.deepEqual(environment.web, { baseUrl: 'http://demo-money:8070' });
    assert.deepEqual(environment.ussd, { url: 'http://demo-money:8070/ussd', serviceCode: '*123#' });
    assert.equal(environment.databases.demo_money?.host, 'postgres');
    assert.equal(environment.databases.demo_money?.passwordSecret, 'demo_money_reader_password');
    assert.equal(environment.databases.demo_money?.password, undefined, 'no secret values');
    assert.deepEqual(environment.secrets, ['demo_money_token', 'demo_agent_password', 'demo_pin']);

    seen.length = 0;
    const second = await seedApi({ apiUrl: url, token: 'cwt_test', environmentFile: STACK_ENV });
    assert.deepEqual(second, { project: 'updated', environment: 'updated', jira: 'linked' });
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      ['GET /v1/projects/demo', 'PATCH /v1/projects/demo', 'PUT /v1/projects/demo/environments/stack', 'GET /v1/projects/demo/jira', 'PUT /v1/projects/demo/jira'],
    );

    // Linked to a real Jira site by someone: the seed keeps that link.
    jiraSite = 'https://acme.atlassian.net';
    seen.length = 0;
    const third = await seedApi({ apiUrl: url, token: 'cwt_test', environmentFile: STACK_ENV });
    assert.equal(third.jira, 'kept');
    assert.ok(!seen.some((s) => s.method === 'PUT' && s.url.endsWith('/jira')));
    assert.equal(jiraSite, 'https://acme.atlassian.net');
  });

  it('says plainly when the token is refused or the API cannot be reached', async () => {
    refuse = true;
    await assert.rejects(seedApi({ apiUrl: url, token: 'cwt_low', environmentFile: STACK_ENV }), (e: unknown) => {
      assert.ok(e instanceof SeedError);
      assert.match(e.message, /refused the token \(403: Your role is too low\.\).*Admin role/);
      return true;
    });
    refuse = false;
    await assert.rejects(seedApi({ apiUrl: 'http://127.0.0.1:9/', token: 'x', environmentFile: STACK_ENV }), /Cannot reach Chainwright's API at http:\/\/127\.0\.0\.1:9\./);
  });
});
