/** Projects and environments against a real Postgres (skipped unless CW_TEST_PG_HOST is set). */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { CreatedToken } from '../auth/tokens.controller.js';
import type { EnvironmentView } from '../environments/environments.controller.js';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { ProjectView } from './projects.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
type Issues = { error: { code: string; message: string; details: { issues: { field: string; message: string }[] } } };

describe('projects and environments (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let admin: string;
  let viewer: string;
  let payments: ProjectView;

  before(async () => {
    api = await startTestApi({ bootstrapToken: OWNER });
    const token = async (role: string): Promise<string> =>
      ((await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: role, role } })).body as CreatedToken).token;
    admin = await token('admin');
    viewer = await token('viewer');
  });

  after(async () => {
    await api?.close();
  });

  const audit = async (action: string) =>
    api.db.selectFrom('audit_log').select(['actor', 'target_id', 'details']).where('action', '=', action).execute();

  it('creates a project and writes the audit log', async () => {
    const res = await api.call('POST', '/v1/projects', {
      token: admin,
      body: { slug: 'payments', name: 'Payments', flowsPath: 'flows/payments' },
    });
    assert.equal(res.status, 201);
    payments = res.body as ProjectView;
    assert.equal(payments.slug, 'payments');
    assert.equal(payments.flowsPath, 'flows/payments');
    const [entry] = await audit('project.create');
    assert.equal(entry?.target_id, payments.id);
    assert.deepEqual(entry?.details, { slug: 'payments', name: 'Payments', flowsPath: 'flows/payments' });
  });

  it('refuses a duplicate slug with 409 and a bad body with every problem', async () => {
    const dup = await api.call('POST', '/v1/projects', { token: admin, body: { slug: 'payments', name: 'Again', flowsPath: 'x' } });
    assert.equal(dup.status, 409);
    assert.equal((dup.body as ErrorBody).error.code, 'project_exists');

    const bad = await api.call('POST', '/v1/projects', { token: admin, body: { slug: 'Bad Slug', name: '', flowsPath: '../etc' } });
    assert.equal(bad.status, 400);
    assert.deepEqual((bad.body as Issues).error.details.issues.map((i) => i.field).sort(), ['flowsPath', 'name', 'slug']);
  });

  it('lets a viewer read but not create', async () => {
    const list = await api.call('GET', '/v1/projects', { token: viewer });
    assert.equal(list.status, 200);
    assert.deepEqual((list.body as { projects: ProjectView[] }).projects.map((p) => p.slug), ['payments']);
    const byId = await api.call('GET', `/v1/projects/${payments.id}`, { token: viewer });
    assert.equal((byId.body as ProjectView).slug, 'payments');
    const create = await api.call('POST', '/v1/projects', { token: viewer, body: { slug: 'x', name: 'x', flowsPath: 'x' } });
    assert.equal(create.status, 403);
  });

  it('updates the name and flows path, recording what changed', async () => {
    const res = await api.call('PATCH', '/v1/projects/payments', { token: admin, body: { name: 'Payments team', flowsPath: 'flows/pay' } });
    assert.equal(res.status, 200);
    const updated = res.body as ProjectView;
    assert.equal(updated.name, 'Payments team');
    assert.ok(updated.updatedAt >= payments.updatedAt);
    const [entry] = await audit('project.update');
    assert.deepEqual(entry?.details, {
      changes: { name: { from: 'Payments', to: 'Payments team' }, flowsPath: { from: 'flows/payments', to: 'flows/pay' } },
    });

    const slug = await api.call('PATCH', '/v1/projects/payments', { token: admin, body: { slug: 'pay' } });
    assert.equal(slug.status, 400);
  });

  it('creates an environment with secret names, then replaces it', async () => {
    const body = {
      env: { baseUrl: 'https://staging.example.com', shortCode: '*123#' },
      data: { msisdn: '254700000001' },
      databases: { core: { host: 'db.staging', database: 'core', user: 'qa', passwordSecret: 'core_db_password' } },
      web: { baseUrl: 'https://portal.staging.example.com' },
      secrets: ['login_pin'],
    };
    const created = await api.call('PUT', '/v1/projects/payments/environments/staging', { token: admin, body });
    assert.equal(created.status, 201);
    const env = created.body as EnvironmentView;
    assert.equal(env.name, 'staging');
    assert.deepEqual(env.env, body.env);
    assert.deepEqual(env.databases, body.databases);
    assert.deepEqual(env.secrets, ['core_db_password', 'login_pin']);

    const replaced = await api.call('PUT', '/v1/projects/payments/environments/staging', {
      token: admin,
      body: { env: { baseUrl: 'https://staging2.example.com' } },
    });
    assert.equal(replaced.status, 200);
    const env2 = replaced.body as EnvironmentView;
    assert.equal(env2.id, env.id);
    assert.equal(env2.databases, undefined, 'PUT replaces every section');
    assert.deepEqual(env2.secrets, []);

    assert.equal((await audit('environment.create')).length, 1);
    const [update] = await audit('environment.update');
    assert.deepEqual(update?.details, { project: 'payments', name: 'staging', sections: ['env'], secretNames: [] });
  });

  it('rejects an environment that contains a secret value and says how to reference it', async () => {
    const res = await api.call('PUT', '/v1/projects/payments/environments/prod', {
      token: admin,
      body: { env: { baseUrl: 'https://x', loginPin: '1234' }, databases: { core: { host: 'h', database: 'd', user: 'u', password: 'pw' } } },
    });
    assert.equal(res.status, 400);
    const body = res.body as Issues;
    assert.equal(body.error.code, 'secret_value');
    assert.match(body.error.message, /never stores/);
    assert.match(body.error.message, /\$\{secrets\.login_pin\}/);
    assert.match(body.error.message, /passwordSecret/);
    assert.deepEqual(body.error.details.issues.map((i) => i.field).sort(), ['databases.core.password', 'env.loginPin']);
    assert.ok(!JSON.stringify(body).includes('1234') && !JSON.stringify(body).includes('"pw"'), 'values are not echoed');

    const stored = await api.db.selectFrom('environments').select('id').where('name', '=', 'prod').execute();
    assert.equal(stored.length, 0);
  });

  it('rejects settings that --env-file would reject, and unknown sections', async () => {
    const res = await api.call('PUT', '/v1/projects/payments/environments/dev', { token: admin, body: { web: { browser: 'netscape' } } });
    assert.equal(res.status, 400);
    assert.equal((res.body as ErrorBody).error.code, 'invalid_environment');

    const unknown = await api.call('PUT', '/v1/projects/payments/environments/dev', { token: admin, body: { vars: {} } });
    assert.equal(unknown.status, 400);
    assert.equal((unknown.body as ErrorBody).error.code, 'invalid_request');

    const badName = await api.call('PUT', '/v1/projects/payments/environments/-bad', { token: admin, body: {} });
    assert.equal(badName.status, 400);
  });

  it('lists and reads environments as a viewer, but only admins change them', async () => {
    const list = await api.call('GET', '/v1/projects/payments/environments', { token: viewer });
    assert.deepEqual((list.body as { environments: EnvironmentView[] }).environments.map((e) => e.name), ['staging']);
    const one = await api.call('GET', '/v1/projects/payments/environments/staging', { token: viewer });
    assert.equal(one.status, 200);
    const missing = await api.call('GET', '/v1/projects/payments/environments/nope', { token: viewer });
    assert.equal(missing.status, 404);
    assert.equal((missing.body as ErrorBody).error.code, 'environment_not_found');
    assert.match((missing.body as ErrorBody).error.message, /Pick one of: staging, or create it with PUT/);
    const put = await api.call('PUT', '/v1/projects/payments/environments/qa', { token: viewer, body: {} });
    assert.equal(put.status, 403);
  });

  it('keeps project-limited tokens inside their project', async () => {
    const other = (await api.call('POST', '/v1/projects', { token: admin, body: { slug: 'lending', name: 'Lending', flowsPath: 'flows/lending' } }))
      .body as ProjectView;
    const scoped = ((await api.call('POST', '/v1/tokens', { token: admin, body: { name: 'pay-admin', role: 'admin', project: 'payments' } })).body as CreatedToken)
      .token;

    const list = await api.call('GET', '/v1/projects', { token: scoped });
    assert.deepEqual((list.body as { projects: ProjectView[] }).projects.map((p) => p.slug), ['payments']);
    assert.equal((await api.call('GET', '/v1/projects/lending', { token: scoped })).status, 404);
    assert.equal((await api.call('GET', `/v1/projects/${other.id}/environments`, { token: scoped })).status, 404);
    const create = await api.call('POST', '/v1/projects', { token: scoped, body: { slug: 'new', name: 'New', flowsPath: 'x' } });
    assert.equal(create.status, 403);
  });

  it('deletes an environment, then a project (owner only), keeping the audit log', async () => {
    assert.equal((await api.call('DELETE', '/v1/projects/payments/environments/staging', { token: admin })).status, 204);
    assert.equal((await api.call('DELETE', '/v1/projects/payments/environments/staging', { token: admin })).status, 404);
    assert.equal((await audit('environment.delete')).length, 1);

    const denied = await api.call('DELETE', '/v1/projects/payments', { token: admin });
    assert.equal(denied.status, 403);
    assert.equal((await api.call('DELETE', '/v1/projects/payments', { token: OWNER })).status, 204);
    assert.equal((await api.call('GET', '/v1/projects/payments', { token: admin })).status, 404);
    const [entry] = await audit('project.delete');
    assert.equal(entry?.target_id, payments.id);
    assert.equal(entry?.actor, 'bootstrap');
  });
});
