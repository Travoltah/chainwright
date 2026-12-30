/**
 * Recording sessions (build plan 17.2, ADR 0060): an Author starts a recording in the API's browser, follows its
 * pictures as server-sent events, clicks and types through the API, and finishing gives a valid flow with those
 * actions, which saves and runs. Needs Postgres (CW_TEST_PG_HOST) and Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromiumInstalled } from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import type { ErrorBody } from '../errors.js';
import type { RunView } from '../runs/runs.controller.js';
import { pgEnabled, startTestApi, type TestApi } from '../test-support.js';
import type { FinishedRecording, RecordingView } from './recordings.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const chromium = await chromiumInstalled();
const skip = !pgEnabled ? 'set CW_TEST_PG_HOST to run' : !chromium ? 'Chromium is not installed' : false;

/** A page with fixed places, so clicks can be sent by position as the studio does. */
const NOTES = `<!doctype html><title>Notes</title><style>body{margin:0;font:16px sans-serif} *{box-sizing:border-box}
  label{position:absolute;left:20px;top:20px} input{position:absolute;left:80px;top:16px;width:300px;height:32px}
  button{position:absolute;left:20px;top:70px;width:160px;height:40px}</style>
  <label for="note">Note</label><input id="note"><button onclick="document.querySelector('#out').textContent = 'Saved: ' + document.querySelector('#note').value">Save note</button>
  <p id="out" style="position:absolute;top:120px;left:20px"></p>`;

const existing = `# Notes team: keep this comment
flow: Notes
id: test.notes
steps:
  - id: open
    channel: web
    actions:
      - goto: /
`;

describe('recording sessions (integration)', { skip }, () => {
  let api: TestApi;
  let site: Server;
  let root = '';

  const call = (method: string, path: string, body?: unknown) => api.call(method, path, { token: OWNER, ...(body === undefined ? {} : { body }) });

  /** Follows a recording's events until `until` says enough; returns what arrived. */
  async function follow(id: string, until: (events: { event: string; data: Record<string, unknown> }[]) => boolean, act?: () => Promise<void>): Promise<{ event: string; data: Record<string, unknown> }[]> {
    const controller = new AbortController();
    const res = await fetch(`${api.base}/v1/projects/rec/recordings/${id}/events`, { headers: { authorization: `Bearer ${OWNER}` }, signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let acting: Promise<void> | undefined;
    const deadline = Date.now() + 20_000;
    try {
      while (!until(events) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
        }
        if (act && !acting && events.some((e) => e.event === 'frame')) acting = act();
      }
      await acting;
    } finally {
      controller.abort();
    }
    return events;
  }

  before(async () => {
    site = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(NOTES);
    });
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
    root = await mkdtemp(join(tmpdir(), 'cw-api-recordings-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'notes.flow.yaml'), existing);
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root });
    await call('POST', '/v1/projects', { slug: 'rec', name: 'Recordings', flowsPath: 'flows' });
    await call('PUT', '/v1/projects/rec/environments/local', { web: { baseUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}`, screenshots: 'off', actionTimeout: '3s' } });
    await call('PUT', '/v1/projects/rec/environments/bare', {});
  });

  after(async () => {
    await api?.close();
    site?.closeAllConnections();
    await new Promise((r) => site?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('records clicks and typing sent through the API, and finishing gives a valid flow that saves and runs (the 17.2 done-when)', async () => {
    const started = await call('POST', '/v1/projects/rec/recordings', { environment: 'local', url: '/' });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const rec = started.body as RecordingView;
    assert.deepEqual([rec.width, rec.height, rec.lines], [1280, 800, ['- goto: /']]);

    // A picture arrives first; then the clicks and typing come back as recorded actions.
    const events = await follow(
      rec.id,
      (es) => es.filter((e) => e.event === 'action').length >= 2,
      async () => {
        for (const input of [
          { type: 'click', x: 200, y: 32 },
          { type: 'type', text: 'Call the bank' },
          { type: 'click', x: 100, y: 90 },
        ]) {
          const done = await call('POST', `/v1/projects/rec/recordings/${rec.id}/input`, input);
          assert.equal(done.status, 204, JSON.stringify(done.body));
        }
      },
    );
    const frame = events.find((e) => e.event === 'frame');
    assert.ok(frame, 'a picture of the page');
    assert.ok(Buffer.from(String(frame.data['image']), 'base64').subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), 'a JPEG');
    assert.deepEqual([frame.data['width'], frame.data['height']], [1280, 800]);
    assert.deepEqual(
      events.filter((e) => e.event === 'action').map((e) => e.data['line']),
      ['type into label "Note"', 'click button "Save note"'],
    );

    const now = (await call('GET', `/v1/projects/rec/recordings/${rec.id}`)).body as RecordingView;
    assert.deepEqual(now.lines, ['- goto: /', '- fill: { target: { label: Note }, value: Call the bank }', '- click: { role: button, name: Save note }']);

    // A taken step id is explained, and the recording stays open for another try.
    const taken = await call('POST', `/v1/projects/rec/recordings/${rec.id}/finish`, { file: 'notes.flow.yaml', step: 'open' });
    assert.equal(taken.status, 400);
    assert.equal((taken.body as ErrorBody).error.code, 'record_unwritable');

    const finished = await call('POST', `/v1/projects/rec/recordings/${rec.id}/finish`, { file: 'notes.flow.yaml', step: 'save_note' });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    const out = finished.body as FinishedRecording;
    assert.deepEqual([out.file, out.created, out.stepId, out.actions, out.secrets], ['notes.flow.yaml', false, 'save_note', 3, []]);
    assert.ok(out.content.startsWith(existing), 'the file is kept as it was, with the step added');
    assert.ok(parseFlow(out.content).flow, 'a valid flow');
    assert.equal((await call('GET', `/v1/projects/rec/recordings/${rec.id}`)).status, 404, 'finishing closes the browser');

    const saved = await call('PUT', '/v1/projects/rec/flows/source', { file: out.file, content: out.content, hash: out.hash });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const run = (await call('POST', '/v1/projects/rec/runs', { environment: 'local', paths: ['notes.flow.yaml'], wait: true })).body as RunView;
    assert.equal(run.status, 'passed');
    const audit = await api.db.selectFrom('audit_log').select(['action', 'details']).where('action', '=', 'flow.record').execute();
    assert.equal(audit.length, 1);
  });

  it('explains what it cannot do, and keeps to a few recordings at once', async () => {
    const code = async (method: string, path: string, body?: unknown) => {
      const res = await call(method, path, body);
      return [res.status, (res.body as ErrorBody | undefined)?.error?.code];
    };
    assert.deepEqual(await code('POST', '/v1/projects/rec/recordings', { environment: 'nope' }), [404, 'environment_not_found']);
    assert.deepEqual(await code('POST', '/v1/projects/rec/recordings', { environment: 'bare' }), [400, 'record_needs_base_url']);
    assert.deepEqual(await code('POST', '/v1/projects/rec/recordings', { environment: 'local', url: 'https://example.com/' }), [400, 'record_other_site']);
    assert.deepEqual(await code('POST', '/v1/projects/rec/recordings/00000000-0000-4000-8000-000000000000/input', { type: 'click', x: 1, y: 1 }), [404, 'recording_not_found']);

    const first = (await call('POST', '/v1/projects/rec/recordings', { environment: 'local' })).body as RecordingView;
    assert.deepEqual(await code('POST', `/v1/projects/rec/recordings/${first.id}/finish`, { file: 'new.flow.yaml' }), [409, 'record_empty']);
    assert.deepEqual(await code('POST', `/v1/projects/rec/recordings/${first.id}/input`, { type: 'press', key: 'F5' }), [400, 'invalid_request']);
    const second = (await call('POST', '/v1/projects/rec/recordings', { environment: 'local' })).body as RecordingView;
    assert.deepEqual(await code('POST', '/v1/projects/rec/recordings', { environment: 'local' }), [429, 'record_busy']);
    assert.equal((await call('DELETE', `/v1/projects/rec/recordings/${first.id}`)).status, 204);
    assert.equal((await call('DELETE', `/v1/projects/rec/recordings/${second.id}`)).status, 204);
    assert.deepEqual(await code('GET', `/v1/projects/rec/recordings/${second.id}`), [404, 'recording_not_found']);
  });
});
