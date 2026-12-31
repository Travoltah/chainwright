/**
 * SCIM groups (build plan 23.3b, ADR 0069), done when: an integration test adds a person to a group through SCIM, they
 * gain the group's role in a project, and lose it when removed from the group. Real Postgres; a locally generated key
 * stands in for Keycloak's signing key. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import type { DirectoryGroupView, GroupRoleView } from '../auth/group-roles.controller.js';
import type { MeBody } from '../auth/me.controller.js';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import { GROUP_SCHEMA, type ScimGroup } from './groups.js';
import { PATCH_SCHEMA, USER_SCHEMA, type ScimUser } from './users.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SCIM = 'scim-token-for-tests-only-0123456789abcdef';
const ISSUER = 'http://keycloak.test/realms/chainwright';
const AUDIENCE = 'chainwright-api';
const FLOW = 'flow: Health\nid: test.health\nsteps:\n  - id: ping\n    channel: api\n    request: { method: GET, url: "http://127.0.0.1:1/" }\n';

describe('SCIM groups (integration)', { skip: pgSkip }, () => {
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
  const scim = async (method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { authorization: `Bearer ${SCIM}` };
    if (body !== undefined) headers['content-type'] = 'application/scim+json';
    const res = await fetch(`${api.base}/v1/scim/v2${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
  };
  const person = async (userName: string): Promise<string> => ((await scim('POST', '/Users', { schemas: [USER_SCHEMA], userName })).body as ScimUser).id;
  const patch = (id: string, ...Operations: unknown[]) => scim('PATCH', `/Groups/${id}`, { schemas: [PATCH_SCHEMA], Operations });
  const save = (token: string, project: string) =>
    api.call('PUT', `/v1/projects/${project}/flows/source`, { token, body: { file: 'health.flow.yaml', content: FLOW, hash: null } });

  before(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    key = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    root = await mkdtemp(join(tmpdir(), 'cw-api-groups-'));
    for (const folder of ['payments', 'lending']) await mkdir(join(root, folder));
    api = await startTestApi({
      bootstrapToken: OWNER,
      scimToken: SCIM,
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

  it("gives a person the group's role while they are in it, and takes it away when they leave (done when)", async () => {
    const fay = await person('fay');
    const created = await scim('POST', '/Groups', { schemas: [GROUP_SCHEMA], displayName: 'Payments testers', externalId: 'entra-g1' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const group = created.body as ScimGroup;
    assert.deepEqual(group.members, []);

    const given = await api.call('PUT', '/v1/projects/payments/groups/payments%20TESTERS', { token: OWNER, body: { role: 'author' } });
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.deepEqual({ ...(given.body as GroupRoleView), grantedAt: 'x' }, { group: { id: group.id, displayName: 'Payments testers' }, role: 'author', members: 0, grantedBy: 'bootstrap', grantedAt: 'x' });

    const token = await signIn('fay', 'viewer');
    assert.equal((await save(token, 'payments')).status, 403, 'not in the group yet: their Keycloak Viewer role applies');

    // Entra ID adds a member like this.
    assert.equal((await patch(group.id, { op: 'Add', path: 'members', value: [{ value: fay }] })).status, 204);
    const saved = await save(token, 'payments');
    assert.ok([200, 201].includes(saved.status), `in the group, they are an Author in payments: ${JSON.stringify(saved.body)}`);
    const refused = await save(token, 'lending');
    assert.equal(refused.status, 403, 'and only there');
    const me = (await api.call('GET', '/v1/me?project=payments', { token })).body as MeBody;
    assert.equal(me.role, 'author');
    assert.equal(me.can['flows.write'], true);
    assert.equal(((await api.call('GET', '/v1/projects/payments/groups', { token })).body as { groups: GroupRoleView[] }).groups[0]?.members, 1);

    const shown = (await scim('GET', `/Groups/${group.id}`)).body as ScimGroup;
    assert.deepEqual(shown.members?.map((m) => m.display), ['fay']);

    // Entra ID removes one member like this.
    assert.equal((await patch(group.id, { op: 'Remove', path: `members[value eq "${fay}"]` })).status, 204);
    const after = await save(token, 'payments');
    assert.equal(after.status, 403, 'out of the group, the role is gone');
    assert.match((after.body as ErrorBody).error.message, /your account has the viewer role/);
    assert.equal(((await api.call('GET', '/v1/me?project=payments', { token })).body as MeBody).role, 'viewer');

    const audit = await api.db.selectFrom('audit_log').select(['action', 'details']).where('target_type', 'in', ['group', 'project']).where('action', 'like', '%group%').orderBy('id').execute();
    assert.deepEqual(
      audit.map((a) => a.action),
      ['group.create', 'project_group_role.set', 'group.update', 'group.update'],
    );
  });

  it("puts a person's own role first, then their groups' highest role, and explains refusals by group", async () => {
    const gil = await person('gil');
    const readers = ((await scim('POST', '/Groups', { schemas: [GROUP_SCHEMA], displayName: 'Readers', members: [{ value: gil }] })).body as ScimGroup).id;
    const runners = ((await scim('POST', '/Groups', { schemas: [GROUP_SCHEMA], displayName: 'Runners', members: [{ value: gil }] })).body as ScimGroup).id;
    await api.call('PUT', `/v1/projects/lending/groups/${readers}`, { token: OWNER, body: { role: 'viewer' } });
    await api.call('PUT', `/v1/projects/lending/groups/${runners}`, { token: OWNER, body: { role: 'runner' } });

    const token = await signIn('gil', 'author');
    const refused = await save(token, 'lending');
    assert.equal(refused.status, 403, 'the highest group role (Runner) replaces the Keycloak Author role here');
    assert.match((refused.body as ErrorBody).error.message, /your role in this project is runner, from your group Runners\. Ask an admin of the project for more access/);

    await api.call('PUT', '/v1/projects/lending/people/gil', { token: OWNER, body: { role: 'author' } });
    assert.ok([200, 201].includes((await save(token, 'lending')).status), "the person's own role comes first");
    await api.call('DELETE', '/v1/projects/lending/people/gil', { token: OWNER });

    // Okta replaces the whole member list.
    assert.equal((await patch(runners, { op: 'replace', path: 'members', value: [] })).status, 204);
    assert.equal(((await api.call('GET', '/v1/me?project=lending', { token })).body as MeBody).role, 'viewer', 'now only Readers gives a role');

    // A person removed through SCIM leaves their groups.
    assert.equal((await scim('DELETE', `/Users/${gil}`)).status, 204);
    assert.deepEqual(((await scim('GET', `/Groups/${readers}`)).body as ScimGroup).members, []);

    // Deleting a group takes away the roles projects gave it.
    assert.equal((await scim('DELETE', `/Groups/${readers}`)).status, 204);
    const left = ((await api.call('GET', '/v1/projects/lending/groups', { token: OWNER })).body as { groups: GroupRoleView[] }).groups.map((g) => g.group.displayName);
    assert.deepEqual(left, ['Runners']);
  });

  it('keeps group names unique, refuses unknown members, and lists groups for the studio', async () => {
    assert.equal((await scim('POST', '/Groups', { schemas: [GROUP_SCHEMA], displayName: 'runners' })).status, 409, 'names are unique without regard to case');
    const unknown = await scim('POST', '/Groups', { schemas: [GROUP_SCHEMA], displayName: 'Ghosts', members: [{ value: '00000000-0000-4000-8000-000000000000' }] });
    assert.equal(unknown.status, 400);
    assert.match((unknown.body as { detail: string }).detail, /Create people through \/Users before adding them to groups/);

    const hal = await person('hal');
    const id = ((await scim('POST', '/Groups', { schemas: [GROUP_SCHEMA], displayName: 'Ops', members: [{ value: hal }] })).body as ScimGroup).id;
    const replaced = await scim('PUT', `/Groups/${id}`, { schemas: [GROUP_SCHEMA], displayName: 'Operations' });
    assert.equal(replaced.status, 200);
    assert.deepEqual((replaced.body as ScimGroup).members, [], 'PUT replaces the members too');
    assert.equal((await patch(id, { op: 'replace', value: { displayName: 'Runners' } })).status, 409);

    const found = (await scim('GET', `/Groups?filter=${encodeURIComponent('displayName eq "OPERATIONS"')}&excludedAttributes=members`)).body as { totalResults: number; Resources: ScimGroup[] };
    assert.equal(found.totalResults, 1);
    assert.equal(found.Resources[0]?.members, undefined);

    const listed = ((await api.call('GET', '/v1/groups', { token: OWNER })).body as { groups: DirectoryGroupView[] }).groups.map((g) => g.displayName);
    assert.ok(listed.includes('Operations') && listed.includes('Runners'));
    assert.equal((await api.call('PUT', '/v1/projects/lending/groups/nobody', { token: OWNER, body: { role: 'viewer' } })).status, 404);
    assert.equal((await api.call('DELETE', '/v1/projects/lending/groups/nobody', { token: OWNER })).status, 204);
    const types = (await scim('GET', '/ResourceTypes')).body as { Resources: { endpoint: string }[] };
    assert.deepEqual(types.Resources.map((t) => t.endpoint), ['/Users', '/Groups']);
  });

  it('lets an admin give groups roles only up to their own', async () => {
    await api.call('PUT', '/v1/projects/payments/people/ivy', { token: OWNER, body: { role: 'admin' } });
    const ivy = await signIn('ivy', 'viewer');
    assert.equal((await api.call('PUT', '/v1/projects/payments/groups/operations', { token: ivy, body: { role: 'admin' } })).status, 200);
    const above = await api.call('PUT', '/v1/projects/payments/groups/operations', { token: ivy, body: { role: 'owner' } });
    assert.equal(above.status, 403);
    await api.call('PUT', '/v1/projects/payments/groups/runners', { token: OWNER, body: { role: 'owner' } });
    const change = await api.call('DELETE', '/v1/projects/payments/groups/runners', { token: ivy });
    assert.equal(change.status, 403);
    assert.match((change.body as ErrorBody).error.message, /The group Runners has the owner role in this project, above your admin role/);
  });
});
