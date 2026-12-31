/**
 * Roles per project for people (build plan 23.2a, ADR 0067), done when: a person who is an Author in one project and
 * a Viewer in another can change flows only in the first. Real Postgres; a locally generated key stands in for
 * Keycloak's signing key. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { MeBody } from './me.controller.js';
import type { PersonView } from './people.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const ISSUER = 'http://keycloak.test/realms/chainwright';
const AUDIENCE = 'chainwright-api';
const FLOW = 'flow: Health\nid: test.health\nsteps:\n  - id: ping\n    channel: api\n    request: { method: GET, url: "http://127.0.0.1:1/" }\n';

describe('roles per project for people (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let root: string;
  let key: CryptoKey;
  const signIn = (username: string, ...roles: string[]): Promise<string> =>
    new SignJWT({ preferred_username: username, name: username, resource_access: { [AUDIENCE]: { roles } } })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setSubject(`sub-${username}`)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);

  before(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    key = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    root = await mkdtemp(join(tmpdir(), 'cw-api-people-'));
    for (const folder of ['payments', 'lending']) await mkdir(join(root, folder));
    api = await startTestApi({
      bootstrapToken: OWNER,
      flowsRoot: root,
      oidc: { settings: { issuer: ISSUER, audience: AUDIENCE, jwksUrl: `${ISSUER}/protocol/openid-connect/certs` }, keys: createLocalJWKSet({ keys: [jwk] }) },
    });
    for (const slug of ['payments', 'lending']) {
      assert.equal((await api.call('POST', '/v1/projects', { token: OWNER, body: { slug, name: slug, flowsPath: slug } })).status, 201);
    }
  });

  after(async () => {
    await api?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const save = (token: string, project: string) =>
    api.call('PUT', `/v1/projects/${project}/flows/source`, { token, body: { file: 'health.flow.yaml', content: FLOW, hash: null } });

  it('makes a Keycloak viewer an Author in one project and leaves them a Viewer in another (done when)', async () => {
    const given = await api.call('PUT', '/v1/projects/payments/people/Alice', { token: OWNER, body: { role: 'author' } });
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.deepEqual({ ...(given.body as PersonView), grantedAt: 'x' }, { username: 'alice', role: 'author', grantedBy: 'bootstrap', grantedAt: 'x' });

    const alice = await signIn('alice', 'viewer');
    const saved = await save(alice, 'payments');
    assert.ok([200, 201].includes(saved.status), `an Author in payments saves a flow: ${JSON.stringify(saved.body)}`);
    const refused = await save(alice, 'lending');
    assert.equal(refused.status, 403, 'a Viewer in lending cannot');
    assert.match((refused.body as ErrorBody).error.message, /needs the author role or higher; your account has the viewer role\. Ask an admin to give you more access in Keycloak, or a role in this project/);

    const inPayments = (await api.call('GET', '/v1/me?project=payments', { token: alice })).body as MeBody;
    assert.equal(inPayments.role, 'author');
    assert.equal(inPayments.project?.slug, 'payments');
    assert.equal(inPayments.can['flows.write'], true);
    const inLending = (await api.call('GET', '/v1/me?project=lending', { token: alice })).body as MeBody;
    assert.equal(inLending.role, 'viewer');
    assert.equal(inLending.can['flows.write'], false);
    const everywhere = (await api.call('GET', '/v1/me', { token: alice })).body as MeBody;
    assert.equal(everywhere.role, 'viewer');
    assert.equal(everywhere.project, null);
  });

  it('refuses a Keycloak viewer with no role in the project an environment change (slice 4.1)', async () => {
    const put = await api.call('PUT', '/v1/projects/lending/environments/staging', { token: await signIn('vera', 'viewer'), body: { env: {} } });
    assert.equal(put.status, 403);
    assert.match((put.body as ErrorBody).error.message, /needs the admin role or higher; your account has the viewer role/);
  });

  it('can also lower a role inside a project, including on routes that name only a run', async () => {
    await api.call('PUT', '/v1/projects/lending/people/rob', { token: OWNER, body: { role: 'viewer' } });
    const rob = await signIn('rob', 'runner');
    const started = await api.call('POST', '/v1/projects/payments/runs', { token: rob, body: { paths: ['health.flow.yaml'], environment: 'none' } });
    assert.notEqual(started.status, 403, 'a Runner elsewhere may start runs');
    const lowered = await api.call('POST', '/v1/projects/lending/runs', { token: rob, body: { paths: ['health.flow.yaml'] } });
    assert.equal(lowered.status, 403);
    assert.match((lowered.body as ErrorBody).error.message, /needs the runner role or higher; your role in this project is viewer\. Ask an admin of the project for more access/);

    // A run in lending, cancelled through /v1/runs/:runId, which names no project.
    assert.ok([200, 201].includes((await save(OWNER, 'lending')).status));
    const run = await api.call('POST', '/v1/projects/lending/runs', { token: OWNER, body: { paths: ['health.flow.yaml'] } });
    const runId = (run.body as { id?: string }).id;
    assert.ok(runId, `a run started in lending: ${JSON.stringify(run.body)}`);
    const cancel = await api.call('POST', `/v1/runs/${runId}/cancel`, { token: rob });
    assert.equal(cancel.status, 403, `the run's project counts: ${JSON.stringify(cancel.body)}`);
    assert.match((cancel.body as ErrorBody).error.message, /your role in this project is viewer/);
  });

  it('lets a project admin give roles up to their own, and audits each change', async () => {
    await api.call('PUT', '/v1/projects/payments/people/ada', { token: OWNER, body: { role: 'admin' } });
    const ada = await signIn('ada', 'viewer');
    assert.equal((await api.call('PUT', '/v1/projects/payments/people/bob', { token: ada, body: { role: 'runner' } })).status, 200);
    const owner = await api.call('PUT', '/v1/projects/payments/people/bob', { token: ada, body: { role: 'owner' } });
    assert.equal(owner.status, 403);
    assert.match((owner.body as ErrorBody).error.message, /cannot give the owner role in this project, because your own role here is admin/);
    await api.call('PUT', '/v1/projects/payments/people/olga', { token: OWNER, body: { role: 'owner' } });
    const above = await api.call('DELETE', '/v1/projects/payments/people/olga', { token: ada });
    assert.equal(above.status, 403);
    assert.match((above.body as ErrorBody).error.message, /olga has the owner role in this project, above your admin role/);
    assert.equal((await api.call('PUT', '/v1/projects/lending/people/bob', { token: ada, body: { role: 'runner' } })).status, 403, 'ada is a Viewer in lending');

    assert.equal((await api.call('DELETE', '/v1/projects/payments/people/bob', { token: ada })).status, 204);
    assert.equal((await api.call('DELETE', '/v1/projects/payments/people/bob', { token: ada })).status, 204, 'again is harmless');
    const people = (await api.call('GET', '/v1/projects/payments/people', { token: await signIn('vera', 'viewer') })).body as { people: PersonView[] };
    assert.deepEqual(people.people.map((p) => [p.username, p.role]), [['ada', 'admin'], ['alice', 'author'], ['olga', 'owner']]);

    const audit = await api.db.selectFrom('audit_log').select(['actor', 'action', 'details']).where('action', 'like', 'project_role.%').orderBy('at').execute();
    assert.ok(audit.some((a) => a.actor === 'user:ada' && a.action === 'project_role.set' && (a.details as { username: string }).username === 'bob'));
    assert.ok(audit.some((a) => a.actor === 'user:ada' && a.action === 'project_role.remove'));
  });

  it('refuses usernames Keycloak would not have, and leaves tokens with their own role', async () => {
    const bad = await api.call('PUT', '/v1/projects/payments/people/not%20a%20name', { token: OWNER, body: { role: 'viewer' } });
    assert.equal(bad.status, 400);
    assert.match((bad.body as ErrorBody).error.message, /is not a Keycloak username/);
    const token = (await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'ci', role: 'viewer' } })).body as { token: string };
    assert.equal((await save(token.token, 'payments')).status, 403, 'project roles are for people, not tokens');
  });
});
