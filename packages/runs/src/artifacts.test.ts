/**
 * Evidence files (build plan slice 2.7). The S3 tests run against a real S3-compatible server (MinIO) when
 * CW_TEST_S3_ENDPOINT is set (CI starts one); the rest use an in-memory store.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { ACTION_LOG_TYPE, PERF_RESULTS_TYPE, PERF_SUMMARY_TYPE, USSD_SESSION_TYPE, type Evidence } from '@chainwright/engine';
import { readArtifactSettings, S3ArtifactStore, storeEvidence, withDownloadLinks, type ArtifactStore } from './artifacts.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

class MemoryStore implements ArtifactStore {
  readonly files = new Map<string, { body: Buffer; contentType: string }>();
  fail = false;
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    if (this.fail) throw new Error('storage is down');
    this.files.set(key, { body, contentType });
  }
  async link(key: string): Promise<{ url: string; expiresAt: string }> {
    return { url: `https://files.example/${key}?signed`, expiresAt: '2030-01-01T00:00:00.000Z' };
  }
}

const evidence: Evidence[] = [
  { kind: 'request', label: 'GET /x', content: 'GET /x' },
  { kind: 'screenshot', label: 'After the step', content: PNG.toString('base64'), contentType: 'image/png' },
  { kind: 'transcript', label: 'USSD session', content: 'CON Welcome\n1. Balance' },
];

describe('evidence files', () => {
  it('uploads screenshots and transcripts and keeps only their keys', async () => {
    const store = new MemoryStore();
    const stored = await storeEvidence(evidence, store, 'runs/r1/step-2');
    assert.deepEqual(stored[0], evidence[0]);
    assert.deepEqual(stored[1], {
      kind: 'screenshot',
      label: 'After the step',
      contentType: 'image/png',
      content: '',
      artifact: { key: 'runs/r1/step-2/2-screenshot.png', bytes: PNG.length },
    });
    assert.deepEqual(stored[2]?.['artifact'], { key: 'runs/r1/step-2/3-transcript.txt', bytes: 22 });
    assert.deepEqual(store.files.get('runs/r1/step-2/2-screenshot.png'), { body: PNG, contentType: 'image/png' });
    assert.equal(store.files.get('runs/r1/step-2/3-transcript.txt')?.body.toString(), 'CON Welcome\n1. Balance');
  });

  it('keeps USSD sessions, web and mobile action logs and load test results inline, so the run page can show them', async () => {
    const store = new MemoryStore();
    const ussd: Evidence = { kind: 'transcript', label: 'USSD session *123#', content: 'Dial *123# from 1 (session s)\n  Menu', contentType: USSD_SESSION_TYPE };
    const actions: Evidence = { kind: 'transcript', label: 'Mobile actions', content: '✓ 1. tap button "Log in" (120 ms)', contentType: ACTION_LOG_TYPE };
    const summary: Evidence = { kind: 'transcript', label: 'Load test summary', content: '120 requests from 2 users', contentType: PERF_SUMMARY_TYPE };
    const series: Evidence = { kind: 'response', label: 'Load test results', content: '{"result":{},"series":[]}', contentType: PERF_RESULTS_TYPE };
    const stored = await storeEvidence([ussd, actions, summary, series], store, 'runs/r1/step-1');
    assert.deepEqual(stored, [ussd, actions, summary, series]);
    assert.equal(store.files.size, 0);
  });

  it('without storage, leaves screenshots out with a message and keeps transcripts inline', async () => {
    const stored = await storeEvidence(evidence, undefined, 'runs/r1/step-2');
    assert.match(String(stored[1]?.['omitted']), /CW_ARTIFACTS_ENDPOINT/);
    assert.equal(stored[1]?.['content'], '');
    assert.deepEqual(stored[2], evidence[2]);
  });

  it('keeps the step result when an upload fails, saying why the file is missing', async () => {
    const store = new MemoryStore();
    store.fail = true;
    const stored = await storeEvidence(evidence, store, 'p');
    assert.match(String(stored[1]?.['omitted']), /could not be stored: storage is down/);
    assert.equal(stored[2]?.['content'], 'CON Welcome\n1. Balance', 'the transcript stays inline');
  });

  it('uploads browser videos and Playwright traces as files, or says why they are not kept', async () => {
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2]);
    const zip = Buffer.from('PK\x03\x04trace');
    const recordings: Evidence[] = [
      { kind: 'video', label: 'Browser video', content: webm.toString('base64'), contentType: 'video/webm' },
      { kind: 'trace', label: 'Playwright trace', content: zip.toString('base64') },
    ];
    const store = new MemoryStore();
    const stored = await storeEvidence(recordings, store, 'runs/r1/recordings/1');
    assert.deepEqual(stored[0]?.['artifact'], { key: 'runs/r1/recordings/1/1-video.webm', bytes: webm.length });
    assert.deepEqual(stored[1], {
      kind: 'trace',
      label: 'Playwright trace',
      contentType: 'application/zip',
      content: '',
      artifact: { key: 'runs/r1/recordings/1/2-trace.zip', bytes: zip.length },
    });
    assert.deepEqual(store.files.get('runs/r1/recordings/1/1-video.webm'), { body: webm, contentType: 'video/webm' });
    assert.deepEqual(store.files.get('runs/r1/recordings/1/2-trace.zip')?.body, zip);

    const without = await storeEvidence(recordings, undefined, 'p');
    assert.equal(without[0]?.['content'], '');
    assert.match(String(without[0]?.['omitted']), /Browser videos and traces are kept only when evidence storage is set up/);
    store.fail = true;
    const failed = await storeEvidence(recordings, store, 'p');
    assert.match(String(failed[1]?.['omitted']), /This Playwright trace could not be stored: storage is down/);
  });

  it('adds short-lived download links to stored files only', async () => {
    const stored = await storeEvidence(evidence, new MemoryStore(), 'runs/r1/step-2');
    const linked = (await withDownloadLinks(stored, new MemoryStore())) as Record<string, unknown>[];
    assert.equal(linked[0]?.['download'], undefined);
    assert.deepEqual(linked[1]?.['download'], { url: 'https://files.example/runs/r1/step-2/2-screenshot.png?signed', expiresAt: '2030-01-01T00:00:00.000Z' });
    const unlinked = (await withDownloadLinks(stored, undefined)) as Record<string, unknown>[];
    assert.equal(unlinked[1]?.['download'], null);
    assert.match(String(unlinked[1]?.['omitted']), /no evidence storage settings/);
  });
});

describe('evidence storage settings', () => {
  it('is off without CW_ARTIFACTS_ENDPOINT', () => {
    assert.deepEqual(readArtifactSettings({}), { problems: [] });
  });

  it('reads every setting, with defaults', () => {
    const { settings, problems } = readArtifactSettings({
      CW_ARTIFACTS_ENDPOINT: 'http://minio:9000',
      CW_ARTIFACTS_PUBLIC_ENDPOINT: 'http://127.0.0.1:9000',
      CW_ARTIFACTS_ACCESS_KEY: 'chainwright',
      CW_ARTIFACTS_SECRET_KEY: 'not-a-real-key',
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(settings, {
      endpoint: 'http://minio:9000',
      publicEndpoint: 'http://127.0.0.1:9000',
      bucket: 'chainwright-evidence',
      region: 'us-east-1',
      accessKey: 'chainwright',
      secretKey: 'not-a-real-key',
      linkSeconds: 900,
    });
  });

  it('explains every problem in plain words', () => {
    const { settings, problems } = readArtifactSettings({
      CW_ARTIFACTS_ENDPOINT: 'minio:9000',
      CW_ARTIFACTS_BUCKET: 'Bad_Bucket',
      CW_ARTIFACTS_LINK_SECONDS: '5',
    });
    assert.equal(settings, undefined);
    assert.equal(problems.length, 5);
    assert.match(problems.join('\n'), /CW_ARTIFACTS_ENDPOINT is "minio:9000"; set it to an http:\/\/ or https:\/\/ address/);
    assert.match(problems.join('\n'), /CW_ARTIFACTS_ACCESS_KEY is not set/);
    assert.match(problems.join('\n'), /CW_ARTIFACTS_BUCKET is "Bad_Bucket"/);
    assert.match(problems.join('\n'), /from 60 to 604800/);
  });
});

const s3 = process.env['CW_TEST_S3_ENDPOINT'];

describe('S3 evidence storage (integration)', { skip: s3 ? false : 'set CW_TEST_S3_ENDPOINT to run' }, () => {
  it('creates the bucket, stores a file, and serves it through a signed link that needs no other credentials', async () => {
    const store = new S3ArtifactStore({
      endpoint: s3 ?? '',
      publicEndpoint: s3 ?? '',
      bucket: `cw-test-${randomBytes(4).toString('hex')}`,
      region: 'us-east-1',
      accessKey: process.env['CW_TEST_S3_ACCESS_KEY'] ?? '',
      secretKey: process.env['CW_TEST_S3_SECRET_KEY'] ?? '',
      linkSeconds: 60,
    });
    try {
      await store.put('runs/r1/step-1/1-screenshot.png', PNG, 'image/png');
      const { url, expiresAt } = await store.link('runs/r1/step-1/1-screenshot.png', 'image/png');
      assert.ok(Date.parse(expiresAt) > Date.now());
      const res = await fetch(url);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
      const tampered = await fetch(url.replace('1-screenshot', '2-screenshot'));
      assert.equal(tampered.status, 403, 'a link works only for its own file');
    } finally {
      store.destroy();
    }
  });
});
