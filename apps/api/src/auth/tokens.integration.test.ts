/** API tokens against a real Postgres (skipped unless CW_TEST_PG_HOST is set). */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { CreatedToken, TokenView } from './tokens.controller.js';

const BOOTSTRAP = 'bootstrap-for-tests-only-0123456789abcdef';

describe('API tokens (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let adminToken: string;
  let adminId: string;

  before(async () => {
    api = await startTestApi({ bootstrapToken: BOOTSTRAP });
  });

  after(async () => {
    await api?.close();
  });

  const create = async (token: string, body: Record<string, unknown>) => api.call('POST', '/v1/tokens', { token, body });

  it('refuses requests without a token, with a plain message and WWW-Authenticate', async () => {
    const res = await api.call('GET', '/v1/tokens');
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    assert.equal((res.body as ErrorBody).error.code, 'unauthenticated');
    assert.match((res.body as ErrorBody).error.message, /Authorization: Bearer <token>/);
  });

  it('refuses a token it does not know', async () => {
    const res = await api.call('GET', '/v1/tokens', { token: 'cwt_not-a-real-token' });
    assert.equal(res.status, 401);
    assert.equal((res.body as ErrorBody).error.code, 'invalid_token');
    assert.match((res.body as ErrorBody).error.message, /not recognised/);
  });

  it('lets the bootstrap token create an admin token, shown once', async () => {
    const res = await create(BOOTSTRAP, { name: 'first-admin', role: 'admin' });
    assert.equal(res.status, 201);
    const created = res.body as CreatedToken;
    assert.match(created.token, /^cwt_/);
    assert.equal(created.prefix, created.token.slice(0, 12));
    assert.equal(created.role, 'admin');
    assert.equal(created.project, null);
    assert.equal(created.createdBy, 'bootstrap');
    adminToken = created.token;
    adminId = created.id;

    const stored = await api.db.selectFrom('api_tokens').selectAll().where('id', '=', created.id).executeTakeFirstOrThrow();
    assert.notEqual(stored.token_hash, created.token);
    assert.ok(!JSON.stringify(stored).includes(created.token), 'the token itself is never stored');
  });

  it('accepts the new token, records its use, and never lists the token or its hash', async () => {
    const res = await api.call('GET', '/v1/tokens', { token: adminToken });
    assert.equal(res.status, 200);
    const { tokens } = res.body as { tokens: TokenView[] };
    const mine = tokens.find((t) => t.id === adminId);
    assert.ok(mine);
    assert.notEqual(mine.lastUsedAt, null);
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes(adminToken));
    assert.ok(!text.includes('token_hash') && !text.includes('"token"'));
  });

  it('writes the creation to the audit log in the same change', async () => {
    const entry = await api.db
      .selectFrom('audit_log')
      .selectAll()
      .where('action', '=', 'token.create')
      .where('target_id', '=', adminId)
      .executeTakeFirstOrThrow();
    assert.equal(entry.actor, 'bootstrap');
    assert.deepEqual(entry.details, { name: 'first-admin', role: 'admin', projectId: null, expiresAt: null });
  });

  it('answers 403 when the role is too low, naming both roles', async () => {
    const viewer = (await create(adminToken, { name: 'reader', role: 'viewer' })).body as CreatedToken;
    const res = await api.call('GET', '/v1/tokens', { token: viewer.token });
    assert.equal(res.status, 403);
    assert.match((res.body as ErrorBody).error.message, /needs the admin role .* has the viewer role/);
  });

  it('does not let an admin create an owner token', async () => {
    const res = await create(adminToken, { name: 'escalate', role: 'owner' });
    assert.equal(res.status, 403);
    assert.match((res.body as ErrorBody).error.message, /cannot create a token with the owner role/);
  });

  it('lists every problem with an invalid body', async () => {
    const res = await create(adminToken, { name: '', role: 'superuser', extra: 1 });
    assert.equal(res.status, 400);
    const body = res.body as ErrorBody & { error: { details: { issues: { field: string }[] } } };
    assert.equal(body.error.code, 'invalid_request');
    const fields = body.error.details.issues.map((i) => i.field).sort();
    assert.deepEqual(fields, ['', 'name', 'role']);
    assert.match(body.error.message, /role must be one of: viewer, runner, author, admin, owner/);
  });

  it('keeps project-scoped tokens inside their project', async () => {
    const [p1, p2] = await api.db
      .insertInto('projects')
      .values([
        { slug: 'payments', name: 'Payments', flows_path: 'flows/payments' },
        { slug: 'lending', name: 'Lending', flows_path: 'flows/lending' },
      ])
      .returning(['id', 'slug'])
      .execute();
    assert.ok(p1 && p2);

    const scoped = (await create(adminToken, { name: 'payments-admin', role: 'admin', project: 'payments' })).body as CreatedToken;
    assert.deepEqual(scoped.project, { id: p1.id, slug: 'payments' });

    // Without a project, a scoped caller's new token stays in the same project.
    const child = (await create(scoped.token, { name: 'ci', role: 'runner' })).body as CreatedToken;
    assert.deepEqual(child.project, { id: p1.id, slug: 'payments' });

    // Another project is invisible to it.
    const other = await create(scoped.token, { name: 'x', role: 'runner', project: p2.id });
    assert.equal(other.status, 404);
    assert.equal((other.body as ErrorBody).error.code, 'project_not_found');

    // It lists only its project's tokens.
    const listed = (await api.call('GET', '/v1/tokens', { token: scoped.token })).body as { tokens: TokenView[] };
    assert.ok(listed.tokens.length >= 2);
    assert.ok(listed.tokens.every((t) => t.project?.id === p1.id));

    // It cannot revoke an all-projects token: that token does not exist for it.
    const res = await api.call('DELETE', `/v1/tokens/${adminId}`, { token: scoped.token });
    assert.equal(res.status, 404);
  });

  it('revokes a token; using it afterwards is refused, and revoking again is harmless', async () => {
    const temp = (await create(adminToken, { name: 'temp', role: 'runner' })).body as CreatedToken;
    const first = await api.call('DELETE', `/v1/tokens/${temp.id}`, { token: adminToken });
    assert.equal(first.status, 204);
    const again = await api.call('DELETE', `/v1/tokens/${temp.id}`, { token: adminToken });
    assert.equal(again.status, 204);

    const use = await api.call('GET', '/v1/tokens', { token: temp.token });
    assert.equal(use.status, 401);
    assert.equal((use.body as ErrorBody).error.code, 'token_revoked');

    const listed = (await api.call('GET', '/v1/tokens', { token: adminToken })).body as { tokens: TokenView[] };
    assert.ok(!listed.tokens.some((t) => t.id === temp.id), 'revoked tokens are hidden by default');
    const all = (await api.call('GET', '/v1/tokens?includeRevoked=true', { token: adminToken })).body as { tokens: TokenView[] };
    assert.ok(all.tokens.some((t) => t.id === temp.id && t.revokedAt !== null));

    const audit = await api.db.selectFrom('audit_log').select('actor').where('action', '=', 'token.revoke').where('target_id', '=', temp.id).execute();
    assert.deepEqual(audit, [{ actor: `token:${adminId}` }]);
  });

  it('answers 404 for unknown or malformed token ids', async () => {
    for (const id of ['00000000-0000-0000-0000-000000000000', 'not-a-uuid']) {
      const res = await api.call('DELETE', `/v1/tokens/${id}`, { token: adminToken });
      assert.equal(res.status, 404);
      assert.equal((res.body as ErrorBody).error.code, 'token_not_found');
    }
  });

  it('refuses expired tokens and says when they expired', async () => {
    const short = (await create(adminToken, { name: 'short', role: 'viewer', expiresInDays: 1 })).body as CreatedToken;
    assert.ok(short.expiresAt !== null);
    await api.db.updateTable('api_tokens').set({ expires_at: sql<Date>`now() - interval '1 hour'` }).where('id', '=', short.id).execute();
    const res = await api.call('GET', '/v1/tokens', { token: short.token });
    assert.equal(res.status, 401);
    assert.equal((res.body as ErrorBody).error.code, 'token_expired');
    assert.match((res.body as ErrorBody).error.message, /expired on \d{4}-\d{2}-\d{2}T/);
  });

  it('keeps /health public', async () => {
    const res = await api.call('GET', '/health');
    assert.equal(res.status, 200);
  });
});
