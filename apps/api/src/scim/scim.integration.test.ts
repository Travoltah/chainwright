/**
 * SCIM people (build plan 23.3a, ADR 0068), done when: an integration test creates and removes a person through SCIM
 * and their access follows. Real Postgres; a locally generated key stands in for Keycloak's signing key. Skipped
 * unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { SCIM_ERROR, type ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import { LIST_SCHEMA, PATCH_SCHEMA, USER_SCHEMA, type ScimUser } from './users.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SCIM = 'scim-token-for-tests-only-0123456789abcdef';
const ISSUER = 'http://keycloak.test/realms/chainwright';
const AUDIENCE = 'chainwright-api';

interface ScimList {
  schemas: string[];
  totalResults: number;
  startIndex: number;
  itemsPerPage: number;
  Resources: ScimUser[];
}
interface ScimErrorBody {
  schemas: string[];
  status: string;
  detail: string;
  scimType?: string;
}

describe('SCIM people (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let key: CryptoKey;
  let jwks: ReturnType<typeof createLocalJWKSet>;
  const signIn = (username: string, ...roles: string[]): Promise<string> =>
    new SignJWT({ preferred_username: username, name: username, resource_access: { [AUDIENCE]: { roles } } })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setSubject(`sub-${username}`)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
  /** A SCIM request as directories send it: application/scim+json. */
  const scim = async (method: string, path: string, body?: unknown, token = SCIM) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/scim+json' };
    if (body !== undefined) headers['content-type'] = 'application/scim+json';
    const res = await fetch(`${api.base}/v1/scim/v2${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type') ?? '', location: res.headers.get('location'), body: text === '' ? undefined : (JSON.parse(text) as unknown) };
  };

  before(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    key = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    jwks = createLocalJWKSet({ keys: [jwk] });
    api = await startTestApi({
      bootstrapToken: OWNER,
      scimToken: SCIM,
      oidc: { settings: { issuer: ISSUER, audience: AUDIENCE, jwksUrl: `${ISSUER}/protocol/openid-connect/certs` }, keys: jwks },
    });
  });

  after(async () => {
    await api?.close();
  });

  it('creates a person, turns them off, then removes them, and their access follows (done when)', async () => {
    const bob = await signIn('bob', 'viewer');
    assert.equal((await api.call('GET', '/v1/projects', { token: bob })).status, 200, 'a person the directory does not know keeps their Keycloak access');

    const created = await scim('POST', '/Users', {
      schemas: [USER_SCHEMA],
      userName: 'Bob',
      externalId: 'entra-123',
      name: { givenName: 'Bob', familyName: 'Builder' },
      emails: [{ value: 'bob@example.test', type: 'work', primary: true }],
      active: true,
      // Directories send more than Chainwright keeps.
      title: 'Engineer',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.match(created.type, /application\/scim\+json/);
    const user = created.body as ScimUser;
    assert.equal(user.userName, 'bob');
    assert.equal(user.active, true);
    assert.deepEqual(user.emails, [{ value: 'bob@example.test', type: 'work', primary: true }]);
    assert.equal(created.location, user.meta.location);
    assert.equal((await api.call('GET', '/v1/projects', { token: bob })).status, 200, 'an active person keeps access');

    const found = (await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "BOB"')}`)).body as ScimList;
    assert.equal(found.totalResults, 1);
    assert.deepEqual(found.schemas, [LIST_SCHEMA]);
    assert.equal(found.Resources[0]?.id, user.id);

    // Entra ID turns people off with a PATCH, sending "False" as a string.
    const off = await scim('PATCH', `/Users/${user.id}`, { schemas: [PATCH_SCHEMA], Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((off.body as ScimUser).active, false);
    const refused = await api.call('GET', '/v1/projects', { token: bob });
    assert.equal(refused.status, 403);
    assert.equal((refused.body as ErrorBody).error.code, 'account_disabled');
    assert.match((refused.body as ErrorBody).error.message, /Your account \(bob\) is turned off in your organisation's directory/);

    // Okta turns them back on with a PATCH without a path.
    const on = await scim('PATCH', `/Users/${user.id}`, { schemas: [PATCH_SCHEMA], Operations: [{ op: 'replace', value: { active: true } }] });
    assert.equal((on.body as ScimUser).active, true);
    assert.equal((await api.call('GET', '/v1/projects', { token: bob })).status, 200, 'turned back on, they have access again');

    assert.equal((await scim('DELETE', `/Users/${user.id}`)).status, 204);
    const removed = await api.call('GET', '/v1/me', { token: bob });
    assert.equal(removed.status, 403, 'a removed person stays refused, though Keycloak still signs them in');
    assert.match((removed.body as ErrorBody).error.message, /is removed from your organisation's directory/);
    assert.equal((await scim('GET', `/Users/${user.id}`)).status, 404);
    assert.equal(((await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "bob"')}`)).body as ScimList).totalResults, 0);

    // Created again, they come back with a new id and their access.
    const again = await scim('POST', '/Users', { schemas: [USER_SCHEMA], userName: 'bob' });
    assert.equal(again.status, 201);
    assert.notEqual((again.body as ScimUser).id, user.id);
    assert.equal((await api.call('GET', '/v1/projects', { token: bob })).status, 200);

    const audit = await api.db.selectFrom('audit_log').select(['actor', 'action']).where('target_type', '=', 'person').orderBy('id').execute();
    assert.deepEqual(
      audit.map((a) => a.action),
      ['person.create', 'person.update', 'person.update', 'person.remove', 'person.create'],
    );
    assert.ok(audit.every((a) => a.actor === 'scim'));
  });

  it('replaces a person with PUT and refuses a userName someone else has', async () => {
    const carol = (await scim('POST', '/Users', { schemas: [USER_SCHEMA], userName: 'carol', displayName: 'Carol' })).body as ScimUser;
    const dave = (await scim('POST', '/Users', { schemas: [USER_SCHEMA], userName: 'dave' })).body as ScimUser;

    const replaced = await scim('PUT', `/Users/${carol.id}`, { schemas: [USER_SCHEMA], userName: 'carol', name: { givenName: 'Carol' }, active: false });
    assert.equal(replaced.status, 200);
    const body = replaced.body as ScimUser;
    assert.equal(body.displayName, undefined, 'PUT clears what it leaves out');
    assert.deepEqual(body.name, { givenName: 'Carol' });
    assert.equal(body.active, false);

    const clash = await scim('POST', '/Users', { schemas: [USER_SCHEMA], userName: 'Dave' });
    assert.equal(clash.status, 409);
    const error = clash.body as ScimErrorBody;
    assert.deepEqual(error.schemas, [SCIM_ERROR]);
    assert.equal(error.status, '409');
    assert.equal(error.scimType, 'uniqueness');
    const renamed = await scim('PATCH', `/Users/${carol.id}`, { schemas: [PATCH_SCHEMA], Operations: [{ op: 'replace', path: 'userName', value: 'dave' }] });
    assert.equal(renamed.status, 409);
    assert.equal((await scim('GET', `/Users/${dave.id}`)).status, 200);
  });

  it('accepts only the SCIM token, and answers in SCIM shape', async () => {
    const owner = await scim('GET', '/Users', undefined, OWNER);
    assert.equal(owner.status, 401, 'the bootstrap token does not work on SCIM');
    assert.match((owner.body as ScimErrorBody).detail, /not the SCIM token/);
    assert.deepEqual((owner.body as ScimErrorBody).schemas, [SCIM_ERROR]);
    const asPerson = await api.call('GET', '/v1/projects', { token: SCIM });
    assert.equal(asPerson.status, 401, 'and the SCIM token works nowhere else');

    const badFilter = await scim('GET', `/Users?filter=${encodeURIComponent('emails co "x"')}`);
    assert.equal(badFilter.status, 400);
    assert.equal((badFilter.body as ScimErrorBody).scimType, 'invalidFilter');
    const noName = await scim('POST', '/Users', { schemas: [USER_SCHEMA] });
    assert.equal(noName.status, 400);
    assert.match((noName.body as ScimErrorBody).detail, /userName is required/);
    assert.equal((await scim('GET', '/Users/not-an-id')).status, 404);

    const config = await scim('GET', '/ServiceProviderConfig');
    assert.equal((config.body as { patch: { supported: boolean } }).patch.supported, true);
    const types = (await scim('GET', '/ResourceTypes')).body as { Resources: { endpoint: string }[] };
    assert.equal(types.Resources[0]?.endpoint, '/Users');
    const schemas = (await scim('GET', '/Schemas')).body as { Resources: { id: string }[] };
    assert.equal(schemas.Resources[0]?.id, USER_SCHEMA);

    const paged = (await scim('GET', '/Users?startIndex=2&count=1')).body as ScimList;
    assert.equal(paged.startIndex, 2);
    assert.equal(paged.itemsPerPage, 1);
    assert.ok(paged.totalResults >= 3);
  });

  it('is off without CW_SCIM_TOKEN, and then Keycloak alone decides', async () => {
    const off = await startTestApi({ bootstrapToken: OWNER, oidc: { settings: { issuer: ISSUER, audience: AUDIENCE, jwksUrl: `${ISSUER}/x` }, keys: jwks } });
    try {
      const res = await fetch(`${off.base}/v1/scim/v2/Users`, { headers: { authorization: `Bearer ${OWNER}` } });
      assert.equal(res.status, 404);
      assert.match(((await res.json()) as ScimErrorBody).detail, /SCIM is turned off on this API\. Set CW_SCIM_TOKEN/);
      await off.db.insertInto('people').values({ user_name: 'erin', active: false }).execute();
      assert.equal((await off.call('GET', '/v1/projects', { token: await signIn('erin', 'viewer') })).status, 200, 'a turned-off row is not checked while SCIM is off');
    } finally {
      await off.close();
    }
  });
});
