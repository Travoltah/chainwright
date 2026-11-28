import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { auditRequest, createAuditLog, type AuditEntry } from './audit.js';

const entry = (time: string): AuditEntry => ({
  time,
  id: 'id-1',
  project: 'payments',
  task: 'author',
  status: 200,
  ms: 5,
  request: { system: 'sys', messages: [{ role: 'user', content: 'Call [PHONE_abc123]' }] },
  reply: { text: 'ok', stop: 'end' },
});

describe('audit log', () => {
  it('writes one JSON line per call into a file per day', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-audit-'));
    try {
      const audit = await createAuditLog(join(dir, 'audit'));
      await audit.write(entry('2026-11-27T10:00:00.000Z'));
      await audit.write(entry('2026-11-27T11:00:00.000Z'));
      await audit.write(entry('2026-11-28T00:00:01.000Z'));
      const lines = (await readFile(join(dir, 'audit', '2026-11-27.jsonl'), 'utf8')).trim().split('\n');
      assert.equal(lines.length, 2);
      assert.deepEqual(JSON.parse(lines[0] ?? ''), entry('2026-11-27T10:00:00.000Z'));
      assert.deepEqual(await readdir(join(dir, 'audit')), ['2026-11-27.jsonl', '2026-11-28.jsonl']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves out prompts and replies when content is off', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-audit-'));
    try {
      const audit = await createAuditLog(dir, { content: false });
      await audit.write(entry('2026-11-27T10:00:00.000Z'));
      const line = JSON.parse(await readFile(join(dir, '2026-11-27.jsonl'), 'utf8')) as AuditEntry;
      assert.equal(line.request, undefined);
      assert.equal(line.reply, undefined);
      assert.equal(line.project, 'payments');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deletes files older than keepDays and nothing else', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-audit-'));
    try {
      for (const name of ['2026-10-01.jsonl', '2026-11-20.jsonl', '2026-11-27.jsonl', 'notes.txt']) await writeFile(join(dir, name), '');
      const audit = await createAuditLog(dir, { keepDays: 7 });
      await audit.prune(new Date('2026-11-27T12:00:00Z'));
      assert.deepEqual((await readdir(dir)).sort(), ['2026-11-20.jsonl', '2026-11-27.jsonl', 'notes.txt']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the parts of a request worth reading, without replay data', () => {
    assert.deepEqual(
      auditRequest({
        task: 'author',
        system: 's',
        messages: [{ role: 'assistant', content: 'a', replay: [{ type: 'thinking' }] }],
        json: { name: 'step', schema: { type: 'object' } },
        effort: 'high',
      }),
      { system: 's', messages: [{ role: 'assistant', content: 'a' }], json: 'step', effort: 'high' },
    );
  });
});
