/**
 * Element fingerprints (build plan 12.2, ADR 0048): a passing web run through the API stores one fingerprint per
 * targeted action, per project, flow file, step and action, replaced by later runs. Failing steps and checks store
 * none. Healing candidates (12.3): when the button is renamed, the run names it from the stored fingerprint. Healing
 * by meaning (12.3c): through a stand-in gateway, a reworded button that rules alone miss is found. In both
 * executor modes. Needs Postgres with pgvector (CW_TEST_PG_HOST) and Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromiumInstalled } from '@chainwright/engine';
import { sql } from 'kysely';
import { pgEnabled, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const GATEWAY_TOKEN = 'gateway-token-for-tests-only-0123';
process.env['CW_GATEWAY_TOKEN'] = GATEWAY_TOKEN;

/** The stand-in embedding model: "Log in" and "Continue" mean the same, everything else means something else. */
const MEANINGS: Record<string, number[]> = { 'Log in': [1, 0, 0], Continue: [0.96, 0.28, 0], Cancel: [0, 1, 0] };

const passing = `flow: Press the button
id: test.fingerprints
steps:
  - id: open
    channel: web
    actions:
      - goto: /page
      - fill: { target: { label: Your name }, value: Ada Lovelace }
      - click: { role: button, name: Log in }
  - id: check
    channel: web
    actions: [{ expect: { target: { text: Clicked }, visible: true } }]
`;

const failing = `flow: Expects the wrong text
id: test.fingerprints-failing
steps:
  - id: open
    channel: web
    actions:
      - goto: /page
      - click: { role: button, name: Log in }
      - expect: { target: { text: Never shown }, visible: true }
    timeout: 4s
`;

const chromium = await chromiumInstalled();
const skip = !pgEnabled ? 'set CW_TEST_PG_HOST to run' : !chromium ? 'Chromium is not installed' : false;

interface Row {
  flow_file: string;
  step_id: string;
  action_index: number;
  fingerprint: Record<string, unknown>;
  picture: string | null;
  embedding: string | null;
  embedding_model: string | null;
  run_id: string | null;
  environment: string | null;
}

for (const mode of RUN_MODES) describe(`element fingerprints (integration, ${mode})`, { skip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let heading = 'Welcome';
  let button = 'Log in';
  let extra = '';
  let gateway: Server;
  /** Whether the stand-in gateway has an embedding model (an embed: section). */
  let embedOn = false;
  const embedCalls: { project: string | undefined; inputs: string[] }[] = [];

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><title>Page</title><h1>${heading}</h1><p id="state">Waiting</p>` +
          `<form aria-label="Greeting"><label>Your name <input name="who"></label>${extra}` +
          `<button type="button" onclick="document.getElementById('state').textContent='Clicked'">${button}</button></form>`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // A stand-in LLM gateway with POST /v1/embed, the way the real one answers (12.3b).
    gateway = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const answer = (status: number, value: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(value));
        };
        if (req.url !== '/v1/embed' || req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return answer(401, { error: { code: 'auth', message: 'no' } });
        if (!embedOn) return answer(404, { error: { code: 'embed_not_configured', message: 'This gateway has no embedding model.' } });
        const { task, inputs } = JSON.parse(body) as { task: string; inputs: string[] };
        assert.equal(task, 'heal');
        embedCalls.push({ project: req.headers['x-chainwright-project'] as string | undefined, inputs });
        answer(200, { vectors: inputs.map((i) => MEANINGS[i] ?? [0, 0, 1]), provider: 'stand-in', model: 'stand-in-embed', usage: { inputTokens: inputs.length } });
      });
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-fingerprints-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'press.flow.yaml'), passing);
    await writeFile(join(root, 'flows', 'failing.flow.yaml'), failing);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, gatewayUrl });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'prints', name: 'Prints', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/prints/environments/local', { token: OWNER, body: { web: { baseUrl, screenshots: 'off', actionTimeout: '2s' } } });
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    gateway?.closeAllConnections();
    await new Promise((r) => gateway?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  const stored = async (): Promise<Row[]> =>
    (await api.db
      .selectFrom('element_fingerprints')
      .select(['flow_file', 'step_id', 'action_index', 'fingerprint', 'picture', sql<string | null>`embedding::text`.as('embedding'), 'embedding_model', 'run_id', 'environment'])
      .orderBy('flow_file')
      .orderBy('step_id')
      .orderBy('action_index')
      .execute()) as Row[];

  const run = async (path: string): Promise<RunView> =>
    (await api.call('POST', '/v1/projects/prints/runs', { token: OWNER, body: { environment: 'local', paths: [path], wait: true } })).body as RunView;

  it('stores one fingerprint per targeted action of a passing web step', async () => {
    const first = await run('press.flow.yaml');
    assert.equal(first.status, 'passed');

    const rows = await stored();
    // goto has no element and expect never heals: the fill and the click are stored.
    assert.deepEqual(rows.map((r) => [r.flow_file, r.step_id, r.action_index]), [
      ['press.flow.yaml', 'open', 1],
      ['press.flow.yaml', 'open', 2],
    ]);
    const [field, button] = rows as [Row, Row];
    assert.equal(field.fingerprint.role, 'textbox');
    assert.equal(field.fingerprint.name, 'Your name');
    assert.deepEqual(field.fingerprint.attributes, { name: 'who' });
    assert.equal(button.fingerprint.name, 'Log in');
    assert.deepEqual(button.fingerprint.target, { role: 'button', name: 'Log in' });
    assert.deepEqual(button.fingerprint.ancestors, ['form "Greeting"']);
    assert.deepEqual(button.fingerprint.labels, ['Welcome']);
    assert.ok(button.picture?.startsWith('iVBOR'), 'the element picture is kept beside the fingerprint');
    assert.equal(button.fingerprint.picture, undefined, 'and not inside it');
    assert.ok(rows.every((r) => r.run_id === first.id && r.environment === 'local'));
    assert.ok(!JSON.stringify(rows).includes('Ada Lovelace'), 'a typed value is never stored');
  });

  it('stores nothing for a step that did not pass', async () => {
    const result = await run('failing.flow.yaml');
    assert.equal(result.status, 'failed');
    assert.ok((await stored()).every((r) => r.flow_file !== 'failing.flow.yaml'));
  });

  it('replaces fingerprints with the latest run, keeping an embedding only while the element is unchanged', async () => {
    await api.db.updateTable('element_fingerprints').set({ embedding: '[0.5,0.25]', embedding_model: 'test-embedder' }).execute();

    const second = await run('press.flow.yaml');
    assert.equal(second.status, 'passed');
    let rows = await stored();
    assert.equal(rows.length, 2, 'replaced, not added');
    assert.ok(rows.every((r) => r.run_id === second.id));
    assert.ok(rows.every((r) => r.embedding === '[0.5,0.25]' && r.embedding_model === 'test-embedder'), 'unchanged elements keep their embedding');

    // The heading above the form is part of each fingerprint (its nearest label), so the elements changed.
    heading = 'Hello again';
    try {
      assert.equal((await run('press.flow.yaml')).status, 'passed');
    } finally {
      heading = 'Welcome';
    }
    rows = await stored();
    assert.deepEqual(rows.map((r) => r.fingerprint.labels), [['Your name', 'Hello again'], ['Hello again']]);
    assert.ok(rows.every((r) => r.embedding === null && r.embedding_model === null), 'a changed element drops its old embedding');
  });

  it('names the element a renamed button most likely is now, from the stored fingerprint (12.3)', async () => {
    // Fingerprints of the page as it is now (the last test changed its heading), then the button is renamed.
    assert.equal((await run('press.flow.yaml')).status, 'passed');
    button = 'Sign in';
    let result: RunView;
    try {
      result = await run('press.flow.yaml');
    } finally {
      button = 'Log in';
    }
    assert.equal(result.status, 'failed', 'suggest only proposes the fix');
    const detail = (await api.call('GET', `/v1/runs/${result.id}`, { token: OWNER })).body as RunDetail;
    const open = detail.steps.find((s) => s.stepId === 'open');
    assert.equal(open?.status, 'error');
    assert.match(open?.message ?? '', /Could not find button "Log in" within 2 s\. It is probably button "Sign in" now \(match 0\.\d+\)/);
    const heal = open?.heal as { from: unknown; candidate?: { target: unknown; score: number }; best: unknown[] } | null;
    assert.deepEqual(heal?.from, { role: 'button', name: 'Log in' });
    assert.deepEqual(heal?.candidate?.target, { role: 'button', name: 'Sign in' });
    assert.ok((heal?.candidate?.score ?? 0) >= 0.8);
    assert.equal(detail.steps.find((s) => s.stepId === 'check')?.heal, null, 'steps that did not heal say null');
  });

  it('with the run option heal: use, passes on the renamed page with one healed step, and the next run fails (12.3d)', async () => {
    assert.equal((await run('press.flow.yaml')).status, 'passed');
    const bad = await api.call('POST', '/v1/projects/prints/runs', { token: OWNER, body: { environment: 'local', paths: ['press.flow.yaml'], heal: 'always' } });
    assert.equal(bad.status, 400);
    button = 'Sign in';
    let healed: RunView;
    let next: RunView;
    try {
      healed = (await api.call('POST', '/v1/projects/prints/runs', { token: OWNER, body: { environment: 'local', paths: ['press.flow.yaml'], wait: true, heal: 'use' } })).body as RunView;
      next = await run('press.flow.yaml');
    } finally {
      button = 'Log in';
    }
    assert.equal(healed.status, 'passed', JSON.stringify(healed.summary));
    assert.equal(healed.selection.heal, 'use', 'the run keeps the option it ran with');
    assert.equal((healed.summary as { steps: { healed: number; passed: number } }).steps.healed, 1);
    assert.equal((healed.summary as { steps: { healed: number; passed: number } }).steps.passed, 2, 'a healed step counts as passed');
    const detail = (await api.call('GET', `/v1/runs/${healed.id}`, { token: OWNER })).body as RunDetail;
    const open = detail.steps.find((s) => s.stepId === 'open');
    assert.equal(open?.status, 'passed');
    const heal = open?.heal as { used?: boolean; from: unknown; candidate?: { target: unknown } } | null;
    assert.equal(heal?.used, true);
    assert.deepEqual(heal?.from, { role: 'button', name: 'Log in' });
    assert.deepEqual(heal?.candidate?.target, { role: 'button', name: 'Sign in' });
    const junit = (await api.call('GET', `/v1/runs/${healed.id}/junit`, { token: OWNER })).body as string;
    assert.match(junit, /<property name="healed" value="Action 3: button &quot;Log in&quot; was missing; used button &quot;Sign in&quot; instead \(match 0\.\d+\)"\/>/);
    const button2 = (await stored()).find((r) => r.step_id === 'open' && r.action_index === 2);
    assert.equal(button2?.fingerprint.name, 'Log in', 'the healed element does not replace the stored fingerprint');

    // A heal never carries over: the next run, without the option, fails on the same page.
    assert.equal(next.status, 'failed');
  });

  it('finds a reworded button that rules alone miss by comparing names through the gateway (12.3c)', async () => {
    assert.equal((await run('press.flow.yaml')).status, 'passed');
    const reworded = async (): Promise<RunDetail['steps'][number] | undefined> => {
      extra = '<button type="button">Cancel</button>';
      button = 'Continue';
      try {
        const result = await run('press.flow.yaml');
        assert.equal(result.status, 'failed');
        return ((await api.call('GET', `/v1/runs/${result.id}`, { token: OWNER })).body as RunDetail).steps.find((s) => s.stepId === 'open');
      } finally {
        extra = '';
        button = 'Log in';
      }
    };
    type Heal = { candidate?: { target: unknown; evidence: string[] }; reason?: string } | null;

    // Without an embedding model (no embed: section), rules alone: no candidate, as in 12.3.
    const byRules = await reworded();
    assert.equal((byRules?.heal as Heal)?.candidate, undefined, JSON.stringify(byRules?.heal));
    assert.equal(embedCalls.length, 0);

    embedOn = true;
    const first = await reworded();
    assert.match(first?.message ?? '', /It is probably button "Continue" now \(match 0\.\d+\)/);
    const heal = first?.heal as Heal;
    assert.deepEqual(heal?.candidate?.target, { role: 'button', name: 'Continue' });
    assert.ok(heal?.candidate?.evidence.some((e) => /^name "Continue" vs "Log in": 0\.96 by meaning$/.test(e)), heal?.candidate?.evidence.join('; '));
    assert.equal(embedCalls.length, 1);
    assert.equal(embedCalls[0]?.project, 'prints', 'the gateway sees the project, for its budgets and audit log');
    assert.deepEqual([...(embedCalls[0]?.inputs ?? [])].sort(), ['Cancel', 'Continue', 'Log in']);
    const row = (await stored()).find((r) => r.step_id === 'open' && r.action_index === 2);
    assert.equal(row?.embedding, '[1,0,0]', "the fingerprint's vector is stored");
    assert.equal(row?.embedding_model, 'stand-in-embed');

    // The next heal of the same element embeds only the page's names.
    await reworded();
    assert.equal(embedCalls.length, 2);
    assert.deepEqual([...(embedCalls[1]?.inputs ?? [])].sort(), ['Cancel', 'Continue']);

    // A vector from another model cannot be compared with this one's, so it is made again.
    await api.db.updateTable('element_fingerprints').set({ embedding_model: 'older-model' }).where('step_id', '=', 'open').where('action_index', '=', 2).execute();
    const again = await reworded();
    assert.deepEqual((again?.heal as Heal)?.candidate?.target, { role: 'button', name: 'Continue' });
    assert.deepEqual(embedCalls.slice(2).map((c) => [...c.inputs].sort()), [['Cancel', 'Continue'], ['Log in']]);
    assert.equal((await stored()).find((r) => r.step_id === 'open' && r.action_index === 2)?.embedding_model, 'stand-in-embed');
    embedOn = false;
  });

  it('stores a heal candidate as one proposed fix, and a rejected fix is neither proposed nor used again (12.4)', async () => {
    await api.db.deleteFrom('heal_proposals').execute();
    assert.equal((await run('press.flow.yaml')).status, 'passed');
    type Proposal = { id: string; file: string; stepId: string; action: number; from: unknown; to: unknown; status: string; seen: number; firstRunId: string; lastRunId: string; beforePicture: string | null; decidedBy: string | null; description: string };
    const list = async (status = 'proposed'): Promise<Proposal[]> =>
      ((await api.call('GET', `/v1/projects/prints/heal-proposals?status=${status}`, { token: OWNER })).body as { proposals: Proposal[] }).proposals;

    button = 'Sign in';
    let first: RunView;
    let second: RunView;
    let afterReject: RunView;
    let used: RunView;
    let proposal: Proposal | undefined;
    try {
      first = await run('press.flow.yaml');
      second = await run('press.flow.yaml');
      const open = await list();
      assert.equal(open.length, 1, JSON.stringify(open));
      proposal = open[0];
      assert.equal(proposal?.file, 'press.flow.yaml');
      assert.equal(proposal?.stepId, 'open');
      assert.equal(proposal?.action, 2);
      assert.deepEqual(proposal?.from, { role: 'button', name: 'Log in' });
      assert.deepEqual(proposal?.to, { role: 'button', name: 'Sign in' });
      assert.equal(proposal?.description, 'button "Sign in"');
      assert.equal(proposal?.seen, 2, 'the second run found the same fix');
      assert.equal(proposal?.firstRunId, first.id);
      assert.equal(proposal?.lastRunId, second.id);
      assert.ok(proposal?.beforePicture?.startsWith('iVBOR'), 'the element as it was, from its last passing run');

      const unknown = await api.call('POST', '/v1/projects/prints/heal-proposals/00000000-0000-4000-8000-000000000000/reject', { token: OWNER });
      assert.equal(unknown.status, 404);
      const rejected = await api.call('POST', `/v1/projects/prints/heal-proposals/${proposal?.id}/reject`, { token: OWNER });
      assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
      assert.equal((rejected.body as Proposal).status, 'rejected');
      assert.ok((rejected.body as Proposal).decidedBy);
      assert.deepEqual(await list(), []);
      const audit = await api.db.selectFrom('audit_log').select(['action', 'target_id']).where('action', '=', 'heal.reject').execute();
      assert.deepEqual(audit, [{ action: 'heal.reject', target_id: proposal?.id ?? '' }]);

      afterReject = await run('press.flow.yaml');
      used = (await api.call('POST', '/v1/projects/prints/runs', { token: OWNER, body: { environment: 'local', paths: ['press.flow.yaml'], wait: true, heal: 'use' } })).body as RunView;
    } finally {
      button = 'Log in';
    }
    // Nothing is proposed again: the step says why, and the rejected proposal is the only one.
    const detail = (await api.call('GET', `/v1/runs/${afterReject.id}`, { token: OWNER })).body as RunDetail;
    const heal = detail.steps.find((s) => s.stepId === 'open')?.heal as { candidate?: unknown; reason?: string } | null;
    assert.equal(heal?.candidate, undefined);
    assert.match(heal?.reason ?? '', /^button "Sign in" is the likely element, but a person rejected it as the fix for this step$/);
    const all = await list('all');
    assert.deepEqual(all.map((p) => [p.status, p.seen]), [['rejected', 2]]);
    // heal: use does not use a rejected fix.
    assert.equal(used.status, 'failed');
  });

  it('accepting a proposed fix changes the flow file so the next run passes, and a changed file makes one stale (12.4b)', async () => {
    await api.db.deleteFrom('heal_proposals').execute();
    const file = join(root, 'flows', 'press.flow.yaml');
    type Proposal = { id: string; status: string };
    const open = async (): Promise<Proposal[]> => ((await api.call('GET', '/v1/projects/prints/heal-proposals', { token: OWNER })).body as { proposals: Proposal[] }).proposals;
    button = 'Sign in';
    try {
      assert.equal((await run('press.flow.yaml')).status, 'failed');
      const [proposal] = await open();
      assert.ok(proposal);
      const res = await api.call('POST', `/v1/projects/prints/heal-proposals/${proposal.id}/accept`, { token: OWNER });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const accepted = res.body as { proposal: Proposal; change: { file: string; hash: string; commit: string | null; pullRequest: unknown } };
      assert.equal(accepted.proposal.status, 'accepted');
      assert.equal(accepted.change.pullRequest, null);
      assert.equal(accepted.change.commit, null);
      assert.equal(await readFile(file, 'utf8'), passing.replace('{ role: button, name: Log in }', '{ role: button, name: Sign in }'));
      assert.equal((await run('press.flow.yaml')).status, 'passed', 'the next run passes with the accepted fix');

      // The page changes back; before the new proposal is accepted, someone edits that action by hand.
      button = 'Log in';
      assert.equal((await run('press.flow.yaml')).status, 'failed');
      const [back] = await open();
      assert.ok(back);
      const edited = passing.replace('{ role: button, name: Log in }', '{ text: Log in }');
      await writeFile(file, edited);
      const stale = await api.call('POST', `/v1/projects/prints/heal-proposals/${back.id}/accept`, { token: OWNER });
      assert.equal(stale.status, 409);
      const error = (stale.body as { error: { code: string; message: string } }).error;
      assert.equal(error.code, 'proposal_stale');
      assert.match(error.message, /no longer targets \{"role":"button","name":"Sign in"\}\. Nothing was changed/);
      assert.equal(await readFile(file, 'utf8'), edited, 'nothing was written');
      const all = ((await api.call('GET', '/v1/projects/prints/heal-proposals?status=all', { token: OWNER })).body as { proposals: Proposal[] }).proposals;
      assert.deepEqual(all.map((p) => p.status).sort(), ['accepted', 'stale']);
    } finally {
      button = 'Log in';
      await writeFile(file, passing);
    }
  });

  it('triages a renamed button as a test that needs updating (12.5)', async () => {
    button = 'Sign in';
    let failed: RunView;
    try {
      failed = await run('press.flow.yaml');
    } finally {
      button = 'Log in';
    }
    assert.equal(failed.status, 'failed');
    const until = Date.now() + 30_000;
    let detail = (await api.call('GET', `/v1/runs/${failed.id}`, { token: OWNER })).body as RunDetail;
    while (detail.triage === null && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      detail = (await api.call('GET', `/v1/runs/${failed.id}`, { token: OWNER })).body as RunDetail;
    }
    assert.deepEqual(
      detail.triage?.map((t) => [t.test, t.stepId, t.category, t.rule]),
      [['press.flow.yaml', 'open', 'test_needs_update', 'heal_candidate']],
    );
    assert.match(detail.triage?.[0]?.summary ?? '', /^button "Log in" is no longer on the page; it is most likely button "Sign in" now \(match \d+%\)\.$/);
  });
});
