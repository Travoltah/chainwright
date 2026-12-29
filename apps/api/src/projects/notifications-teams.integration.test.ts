/**
 * Notifications in Microsoft Teams (build plan 14.2, ADR 0051), against a Teams workflow webhook stand-in and a real
 * Postgres: the same checks as for Slack. A failed run posts one card, the next passing run posts a recovery card
 * once, and later passing runs post nothing. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { cardText, startFakeTeams, type FakeTeams, type FakeTeamsCard } from '@chainwright/teams/testing';
import type { ErrorBody } from '../errors.js';
import type { RunDetail } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { NotificationsView } from './notifications.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

describe('Notifications in Teams (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let teams: FakeTeams;
  let target: Server;
  let root = '';
  let healthy = false;

  const call = (method: string, path: string, body?: unknown) => api.call(method, path, { token: OWNER, ...(body === undefined ? {} : { body }) });
  const run = async (): Promise<RunDetail> => {
    const res = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (await call('GET', `/v1/runs/${(res.body as { id: string }).id}`)).body as RunDetail;
  };
  /** Waits until Teams has `count` cards, then a little longer, so a second post of the same run would show. */
  const cards = async (count: number): Promise<FakeTeamsCard[]> => {
    const until = Date.now() + 15_000;
    while (teams.cards().length < count) {
      if (Date.now() > until) assert.fail(`Teams has ${teams.cards().length} cards, not ${count}; calls: ${teams.calls.slice(-6).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    return teams.cards();
  };

  before(async () => {
    target = createServer((_req, res) => res.writeHead(healthy ? 200 : 500).end('{}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    teams = await startFakeTeams();
    root = await mkdtemp(join(tmpdir(), 'cw-teams-it-'));
    await mkdir(join(root, 'flows', 'smoke'), { recursive: true });
    await writeFile(
      join(root, 'flows', 'smoke', 'cash-out.flow.yaml'),
      `flow: Agent cash-out\nid: teams.cash-out\nsteps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "${url}/cash-out" }\n    assert: { status: 200 }\n`,
    );
    await mkdir(join(root, 'secrets'));
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets'), studioUrl: 'https://studio.example' });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await teams?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('sets a Teams channel once its webhook secret is set', async () => {
    const settings = { channels: [{ name: 'qa-team', type: 'teams' }], rules: [{ channel: 'qa-team', when: 'failure' }, { channel: 'qa-team', when: 'recovery' }] };
    const missing = await call('PUT', '/v1/projects/payments/notifications', settings);
    assert.equal(missing.status, 409);
    assert.match((missing.body as ErrorBody).error.message, /The secret "teams_webhook_url" is not set\./);
    const wrong = await call('PUT', '/v1/projects/payments/notifications', { ...settings, channels: [{ name: 'qa-team', type: 'teams', channel: '#qa' }] });
    assert.match(JSON.stringify(wrong.body), /posts to the channel the workflow names/);

    await writeFile(join(root, 'secrets', 'teams_webhook_url'), `${teams.webhookUrl}\n`);
    const set = await call('PUT', '/v1/projects/payments/notifications', settings);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual((set.body as NotificationsView).channels, [{ name: 'qa-team', type: 'teams', webhookSecret: 'teams_webhook_url' }]);
  });

  it('posts one card for a failed run, with a summary and a button to the run', async () => {
    const failed = await run();
    assert.equal(failed.status, 'failed');
    const [card, ...rest] = await cards(1);
    assert.equal(rest.length, 0);
    const text = cardText(card!);
    assert.match(text, /^Payments: the run failed \(1 of 1 tests failed\)/);
    assert.match(text, /- \*\*Agent cash-out\*\* \(smoke\/cash-out\.flow\.yaml\) at "The service answers": /);
    assert.match(text, new RegExp(`Run: ${failed.id}`));
    assert.deepEqual(card!.actions, [{ type: 'Action.OpenUrl', title: 'Open the run', url: `https://studio.example/projects/payments/runs/${failed.id}` }]);
  });

  it('posts one recovery card when the tests pass again, and nothing for the passing runs after that', async () => {
    healthy = true;
    assert.equal((await run()).status, 'passed');
    const all = await cards(2);
    assert.equal(all.length, 2);
    assert.match(cardText(all[1]!), /^Payments: the run passed again \(1 of 1 tests passed\)/);
    assert.equal((all[1]!.body[0] as { color: string }).color, 'Good');
    assert.equal((await run()).status, 'passed');
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(teams.cards().length, 2, 'a second passing run is no recovery');
  });
});
