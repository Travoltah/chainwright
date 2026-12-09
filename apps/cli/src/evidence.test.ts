import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DatasetRunResult, RunResult } from '@chainwright/engine';
import { hasRecordings, writeEvidence } from './evidence.js';

const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]);
const ZIP = Buffer.from('PK\x03\x04trace');

const run = (evidence?: RunResult['evidence']): RunResult => ({
  flowId: 'portal.login',
  flowName: 'Portal login',
  status: 'failed',
  startedAt: new Date(0).toISOString(),
  durationMs: 10,
  steps: [
    {
      id: 'login',
      phase: 'steps',
      channel: 'web',
      status: 'failed',
      attempts: 1,
      durationMs: 5,
      assertions: [],
      extracted: {},
      evidence: [{ kind: 'transcript', label: 'Browser actions', content: '✓ 1. open /login' }],
    },
  ],
  ...(evidence ? { evidence } : {}),
});

describe('--evidence files', () => {
  it("writes each run's browser video and trace next to its step files", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-cli-evidence-'));
    try {
      const report: DatasetRunResult = {
        flowId: 'portal.login',
        flowName: 'Portal login',
        status: 'failed',
        startedAt: new Date(0).toISOString(),
        durationMs: 20,
        rows: [
          {
            row: 1,
            label: 'first',
            result: run([
              { kind: 'video', label: 'Browser video', content: WEBM.toString('base64'), contentType: 'video/webm' },
              { kind: 'trace', label: 'Playwright trace', content: ZIP.toString('base64'), contentType: 'application/zip' },
            ]),
          },
          { row: 2, label: 'second', result: run() },
        ],
      };
      assert.equal(hasRecordings(report), true);
      assert.equal(await writeEvidence(report, 'out', dir), 4);
      const row1 = join(dir, 'out', 'portal-login', 'row-1');
      assert.deepEqual((await readdir(row1)).sort(), ['login-1-browser-actions.txt', 'run-1-browser-video.webm', 'run-2-playwright-trace.zip']);
      assert.deepEqual(await readFile(join(row1, 'run-1-browser-video.webm')), WEBM);
      assert.deepEqual(await readFile(join(row1, 'run-2-playwright-trace.zip')), ZIP);
      assert.deepEqual(await readdir(join(dir, 'out', 'portal-login', 'row-2')), ['login-1-browser-actions.txt']);
      assert.equal(hasRecordings(run()), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
