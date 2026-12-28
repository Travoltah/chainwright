/** Process templates through the API (build plan 13.3, ADR 0050). Skipped unless CW_TEST_PG_HOST is set. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseFlow } from '@chainwright/flow-schema';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const PING = [
  'template:',
  '  name: ping',
  '  title: Ping a service',
  '  description: Checks a service answers.',
  '  parameters:',
  '    - name: path',
  '      description: The path to call',
  '      example: /health',
  '    - name: status',
  '      description: The status it answers with',
  '      type: number',
  '      default: 200',
  '',
  'flow: Ping {{path}}',
  'id: t.ping',
  'steps:',
  '  - id: ping',
  '    channel: api',
  '    request: { url: "${env.baseUrl}{{path}}" }',
  '    assert: { status: "{{status}}" }',
  '',
].join('\n');

describe('process templates (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let root: string;
  let viewer: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'cw-api-templates-'));
    await mkdir(join(root, 'flows', 'templates'), { recursive: true });
    await writeFile(join(root, 'flows', 'templates', 'ping.template.yaml'), PING);
    // A project template hides Chainwright's of the same name.
    await writeFile(join(root, 'flows', 'templates', 'cash-out.template.yaml'), PING.replace('name: ping', 'name: cash-out').replace('Ping a service', 'Our cash-out'));
    await writeFile(join(root, 'flows', 'templates', 'broken.template.yaml'), 'flow: X\nid: x\nsteps: []\n');
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root });
    assert.equal((await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'tpl', name: 'Templates', flowsPath: 'flows' } })).status, 201);
    viewer = ((await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'reader', role: 'viewer' } })).body as { token: string }).token;
  });

  after(async () => {
    await api?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("lists the project's templates first, then Chainwright's, and the broken ones apart", async () => {
    const res = await api.call('GET', '/v1/projects/tpl/templates', { token: viewer });
    assert.equal(res.status, 200);
    const body = res.body as { templates: { name: string; title: string; origin: string; parameters: { name: string }[] }[]; broken: { name: string; issues: { message: string }[] }[] };
    assert.deepEqual(
      body.templates.map((t) => `${t.origin}:${t.name}`),
      ['project:cash-out', 'project:ping', 'chainwright:airtime-top-up', 'chainwright:kyc-upgrade', 'chainwright:loan-disbursement', 'chainwright:p2p-transfer', 'chainwright:sim-swap-check'],
    );
    assert.equal(body.templates[0]?.title, 'Our cash-out');
    assert.deepEqual(body.templates[1]?.parameters.map((p) => p.name), ['path', 'status']);
    assert.deepEqual(body.broken.map((b) => b.name), ['broken']);
    assert.match(body.broken[0]?.issues[0]?.message ?? '', /starts with a template: section/);
  });

  it('makes a flow with the values given and the defaults, and saves nothing', async () => {
    const res = await api.call('POST', '/v1/projects/tpl/templates/ping/flow', { token: viewer, body: { values: { path: '/status' } } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const made = res.body as { template: string; file: string; content: string };
    assert.equal(made.file, 'ping.flow.yaml');
    assert.match(made.content, /^# Made from the ping template with the studio\. /);
    assert.match(made.content, /url: "\$\{env\.baseUrl\}\/status"/);
    assert.match(made.content, /status: 200/);
    assert.deepEqual(parseFlow(made.content).issues.filter((i) => i.level === 'error'), []);
    const flows = (await api.call('GET', '/v1/projects/tpl/flows', { token: viewer })).body as { flows: unknown[] };
    assert.equal(flows.flows.length, 0, 'nothing was saved, and templates are not listed as flows');
  });

  it('says which value is missing or wrong, by parameter', async () => {
    const res = await api.call('POST', '/v1/projects/tpl/templates/ping/flow', { token: viewer, body: { values: { status: 'ok', colour: 'red' } } });
    assert.equal(res.status, 400);
    const error = (res.body as { error: { code: string; message: string; details: { issues: { field: string; message: string }[] } } }).error;
    assert.equal(error.code, 'template_values');
    assert.deepEqual(error.details.issues, [
      { field: 'values', message: 'The ping template has no parameter "colour". Its parameters: path, status.' },
      { field: 'values.path', message: 'Give path: The path to call (for example /health).' },
      { field: 'values.status', message: 'status must be a number, not "ok".' },
    ]);
  });

  it('answers 404 for a template that does not exist and 409 for one with mistakes', async () => {
    const missing = await api.call('POST', '/v1/projects/tpl/templates/nope/flow', { token: viewer, body: {} });
    assert.equal(missing.status, 404);
    assert.match((missing.body as { error: { message: string } }).error.message, /There is no template "nope"\. Templates: broken, cash-out, ping, airtime-top-up/);
    const broken = await api.call('POST', '/v1/projects/tpl/templates/broken/flow', { token: viewer, body: {} });
    assert.equal(broken.status, 409);
    assert.equal((broken.body as { error: { code: string } }).error.code, 'template_invalid');
  });
});
