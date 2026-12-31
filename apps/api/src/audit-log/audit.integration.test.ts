/**
 * A tamper-evident audit log (build plan 23.4, ADR 0071), done when: changing a stored entry is detected by the check,
 * in a test. Real Postgres. Tampering is done as the database owner could, with triggers switched off for the
 * session. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sql, type Transaction } from 'kysely';
import type { Database } from '../db/types.js';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import { GENESIS, type ChainReport } from './chain.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

interface Exported {
  id: string;
  at: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

describe('tamper-evident audit log (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  const verify = async (query = '') => {
    const res = await api.call('GET', `/v1/audit/verify${query}`, { token: OWNER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body as ChainReport;
  };
  /** Changes stored rows as someone with the database's owner password could, past the triggers. */
  const tamper = (change: (trx: Transaction<Database>) => Promise<unknown>) =>
    api.db.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx);
      await change(trx);
    });

  before(async () => {
    api = await startTestApi({ bootstrapToken: OWNER });
  });

  after(async () => {
    await api?.close();
  });

  it('chains entries as they are written, even many at once', async () => {
    assert.deepEqual(await verify(), { ok: true, entries: 0, head: null, problem: null });
    for (const slug of ['alpha', 'beta']) {
      assert.equal((await api.call('POST', '/v1/projects', { token: OWNER, body: { slug, name: slug, flowsPath: slug } })).status, 201);
    }
    // Writers in parallel still form one chain.
    const made = await Promise.all(Array.from({ length: 12 }, (_, i) => api.call('POST', '/v1/tokens', { token: OWNER, body: { name: `ci-${i}`, role: 'viewer' } })));
    assert.ok(made.every((r) => r.status === 201));

    const report = await verify();
    assert.equal(report.ok, true, JSON.stringify(report.problem));
    assert.equal(report.entries, 14);
    const rows = await api.db.selectFrom('audit_log').select(['id', 'prev_hash', 'hash']).orderBy('id').execute();
    assert.equal(rows[0]?.prev_hash, GENESIS);
    for (let i = 1; i < rows.length; i++) assert.equal(rows[i]?.prev_hash, rows[i - 1]?.hash);
    assert.deepEqual(report.head, { id: rows.at(-1)?.id, at: report.head?.at, hash: rows.at(-1)?.hash });
  });

  it('refuses changes and deletes through the database', async () => {
    await assert.rejects(api.db.updateTable('audit_log').set({ actor: 'someone-else' }).where('action', '=', 'project.create').execute(), /The audit log cannot be changed or deleted/);
    await assert.rejects(api.db.deleteFrom('audit_log').execute(), /The audit log cannot be changed or deleted/);
    await assert.rejects(sql`truncate audit_log`.execute(api.db), /The audit log cannot be changed or deleted/);
    assert.equal((await verify()).ok, true);
  });

  it('detects a stored entry that was changed, and one that was removed (done when)', async () => {
    const before = await verify();
    const third = await api.db.selectFrom('audit_log').select(['id', 'details']).orderBy('id').offset(2).limit(1).executeTakeFirstOrThrow();

    await tamper((trx) => trx.updateTable('audit_log').set({ details: JSON.stringify({ ...third.details, role: 'owner' }) }).where('id', '=', third.id).execute());
    const changed = await verify();
    assert.equal(changed.ok, false);
    assert.deepEqual(changed.problem, { id: third.id, kind: 'changed', message: `Entry ${third.id} was changed after it was written: its content no longer matches its hash.` });
    assert.equal(changed.entries, 3, 'the check stops at the first entry that does not fit');

    // Putting it back makes the chain whole again.
    await tamper((trx) => trx.updateTable('audit_log').set({ details: JSON.stringify(third.details) }).where('id', '=', third.id).execute());
    assert.equal((await verify()).ok, true);

    // Removing an entry breaks the link to the next one.
    const fifth = await api.db.selectFrom('audit_log').select('id').orderBy('id').offset(4).limit(1).executeTakeFirstOrThrow();
    const sixth = await api.db.selectFrom('audit_log').select('id').orderBy('id').offset(5).limit(1).executeTakeFirstOrThrow();
    await tamper((trx) => trx.deleteFrom('audit_log').where('id', '=', fifth.id).execute());
    const removed = await verify();
    assert.equal(removed.problem?.kind, 'removed_or_reordered');
    assert.equal(removed.problem?.id, sixth.id);
    assert.match(removed.problem?.message ?? '', /does not follow the entry before it/);

    // Rewriting the chain from there on fits again, but not the head recorded earlier.
    await tamper(async (trx) => {
      const rows = await trx.selectFrom('audit_log').select('id').orderBy('id').execute();
      let prev = GENESIS;
      for (const row of rows) {
        const updated = await trx
          .updateTable('audit_log')
          .set({ prev_hash: prev, hash: sql<string>`audit_log_hash(${prev}, id, at, actor, action, target_type, target_id, details)` })
          .where('id', '=', row.id)
          .returning('hash')
          .executeTakeFirstOrThrow();
        prev = updated.hash;
      }
    });
    const rewritten = await verify();
    assert.equal(rewritten.ok, true, `a full rewrite fits the chain by itself: ${JSON.stringify(rewritten.problem)}`);
    const caught = await verify(`?checkpoint=${before.head?.id}:${before.head?.hash}`);
    assert.equal(caught.ok, false);
    assert.equal(caught.problem?.kind, 'checkpoint');
    assert.match(caught.problem?.message ?? '', /has a different hash from the one you recorded/);

    const gone = await verify(`?checkpoint=999999:${'a'.repeat(64)}`);
    assert.match(gone.problem?.message ?? '', /no longer in the log/);
    const bad = await api.call('GET', '/v1/audit/verify?checkpoint=latest', { token: OWNER });
    assert.equal(bad.status, 400);
    assert.match((bad.body as ErrorBody).error.message, /give it as <id>:<hash>/);
  });

  it('exports the log with its hashes, as JSON Lines or CSV', async () => {
    const res = await fetch(`${api.base}/v1/audit/export`, { headers: { authorization: `Bearer ${OWNER}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/x-ndjson/);
    assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="chainwright-audit-\d{4}-\d{2}-\d{2}\.jsonl"/);
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l) as Exported);
    const stored = await api.db.selectFrom('audit_log').select(['id', 'hash']).orderBy('id').execute();
    assert.deepEqual(lines.map((l) => [l.id, l.hash]), stored.map((s) => [s.id, s.hash]));
    assert.equal(lines[0]?.action, 'project.create');
    assert.equal(lines[0]?.actor, 'bootstrap');
    assert.match(lines[0]?.at ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/, 'to the microsecond, as hashed');

    const csv = await fetch(`${api.base}/v1/audit/export?format=csv`, { headers: { authorization: `Bearer ${OWNER}` } });
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
    const rows = (await csv.text()).trim().split('\n');
    assert.equal(rows[0], 'id,at,actor,action,targetType,targetId,details,prevHash,hash');
    assert.equal(rows.length, stored.length + 1);
    assert.match(rows[1] ?? '', /^\d+,[^,]+,bootstrap,project\.create,project,[0-9a-f-]+,"\{""/);

    const future = await fetch(`${api.base}/v1/audit/export?from=2999-01-01T00:00:00Z`, { headers: { authorization: `Bearer ${OWNER}` } });
    assert.equal(await future.text(), '');
  });

  it('is for admins with access to every project', async () => {
    const runner = ((await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'runner', role: 'runner' } })).body as { token: string }).token;
    assert.equal((await api.call('GET', '/v1/audit/verify', { token: runner })).status, 403);
    const limited = ((await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'alpha-admin', role: 'admin', project: 'alpha' } })).body as { token: string }).token;
    const refused = await api.call('GET', '/v1/audit/export', { token: limited });
    assert.equal(refused.status, 403);
    assert.match((refused.body as ErrorBody).error.message, /covers every project, and this token is limited to one/);
  });
});
