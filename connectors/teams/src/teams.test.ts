import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PermanentDeliveryError, type RunNotice } from '@chainwright/connector-sdk';
import { escapeCardText, isPostableUrl, notify, postWorkflow, TeamsError, teamsConnector, teamsMessage } from './index.js';
import { cardText, startFakeTeams, type FakeTeams, type FakeTeamsCard } from './testing.js';

const notice = (over: Partial<RunNotice> = {}): RunNotice => ({
  event: 'failed',
  runId: 'run-1',
  project: 'payments',
  projectName: 'Payments',
  status: 'failed',
  environment: 'staging',
  startedBy: 'A schedule',
  tests: { total: 5, passed: 3, failed: 2 },
  durationMs: 64_000,
  message: null,
  failing: [
    { test: 'smoke/cash-out.flow.yaml', flowName: 'Agent cash-out', step: 'The service answers', cause: 'status: expected 200, got 500' },
    { test: 'smoke/broken.flow.yaml', flowName: '[Broken](https://evil.example)', step: null, cause: 'The file could not run.' },
  ],
  moreFailing: 0,
  runUrl: 'https://studio.example/projects/payments/runs/run-1',
  finishedAt: '2026-12-29T10:00:00.000Z',
  ...over,
});

const card = (n: RunNotice): FakeTeamsCard => {
  const content = teamsMessage(n).attachments[0]!.content as { body: unknown[]; actions?: FakeTeamsCard['actions'] };
  return { body: content.body, actions: content.actions ?? [] };
};

describe('Teams cards', () => {
  it('say what failed, where, and link to the run', () => {
    const m = teamsMessage(notice());
    assert.equal(m.type, 'message');
    assert.equal(m.attachments[0]?.contentType, 'application/vnd.microsoft.card.adaptive');
    const c = card(notice());
    assert.deepEqual((c.body[0] as { color: string }).color, 'Attention');
    const text = cardText(c);
    assert.match(text, /^Payments: the run failed in staging \(2 of 5 tests failed\)/);
    assert.match(text, /- \*\*Agent cash-out\*\* \(smoke\/cash-out\.flow\.yaml\) at "The service answers": status: expected 200, got 500/);
    assert.match(text, /\*\*\\\[Broken\\\]\(https:\/\/evil\.example\)\*\*/, 'names are escaped, so they cannot make links');
    assert.match(text, /Environment: staging\nStarted by: A schedule\nTook: 1 min 4 s\nRun: run-1/);
    assert.deepEqual(c.actions, [{ type: 'Action.OpenUrl', title: 'Open the run', url: 'https://studio.example/projects/payments/runs/run-1' }]);
  });

  it('say a recovery and a run that could not finish', () => {
    const recovered = card(notice({ event: 'recovered', status: 'passed', tests: { total: 5, passed: 5, failed: 0 }, failing: [], runUrl: null }));
    assert.equal((recovered.body[0] as { color: string }).color, 'Good');
    assert.match(cardText(recovered), /^Payments: the run passed again in staging/);
    assert.deepEqual(recovered.actions, [], 'no button without a studio address');
    const error = card(notice({ event: 'finished', status: 'error', failing: [], message: 'The environment was deleted.', moreFailing: 2 }));
    assert.equal((error.body[0] as { color: string }).color, 'Warning');
    assert.match(cardText(error), /could not finish[\s\S]*The environment was deleted\.\n…and 2 more failing tests\./);
    assert.equal(escapeCardText('a_b*c'), 'a\\_b\\*c');
  });
});

describe('posting to Teams', () => {
  let teams: FakeTeams;
  before(async () => {
    teams = await startFakeTeams();
  });
  after(() => teams.close());

  it('posts the card through a workflow webhook', async () => {
    assert.deepEqual(await notify({ target: { webhookSecret: 'teams_webhook_url' }, notice: notice() }, { secret: async () => `${teams.webhookUrl}\n` }), { via: 'workflow' });
    assert.equal(teams.cards().length, 1);
    assert.match(cardText(teams.cards()[0]!), /Agent cash-out/);
  });

  it('tries again when Teams is busy, and gives up with the reason when Teams refuses', async () => {
    teams.failPosts(503);
    await assert.rejects(postWorkflow(teams.webhookUrl, teamsMessage(notice())), (e: TeamsError) => e.retry && /tried again later/.test(e.message));
    await assert.rejects(postWorkflow(`${teams.url}/workflows/deleted/triggers/manual/paths/invoke?sig=x`, teamsMessage(notice())), (e: TeamsError) => e.code === 'teams_gone' && !e.retry);
    await assert.rejects(postWorkflow(teams.webhookUrl.replace('sig=stand-in-signature', 'sig=wrong'), teamsMessage(notice())), (e: TeamsError) => e.code === 'teams_auth' && !e.retry);
    await assert.rejects(postWorkflow('http://example.com/hook', teamsMessage(notice())), (e: TeamsError) => e.code === 'teams_refused');
    const gone = await startFakeTeams();
    await gone.close();
    await assert.rejects(postWorkflow(gone.webhookUrl, teamsMessage(notice())), (e: TeamsError) => e.code === 'teams_unreachable' && e.retry);
    assert.equal(isPostableUrl('https://user:pw@prod.example/x'), false);
  });

  it('is a connector whose notify sink gives up only on refusals, and logs them', async () => {
    const logged: string[] = [];
    const c = teamsConnector();
    const deliver = (secrets: Record<string, string>) =>
      c.notify!({ payload: { target: { webhookSecret: 'hook' }, notice: notice() } as unknown as Record<string, unknown>, idempotencyKey: 'notify:run-1:team', attempt: 1 }, {
        settings: {},
        secret: async (n: string) => secrets[n],
        log: (m: string) => logged.push(m),
      } as never);
    await assert.rejects(deliver({}), (e: Error) => !(e instanceof PermanentDeliveryError) && /secret "hook" is not set/.test(e.message));
    await assert.rejects(deliver({ hook: `${teams.url}/nope` }), PermanentDeliveryError);
    assert.deepEqual(logged.map((m) => m.slice(0, 44)), ['A Teams message was given up: Teams has no w']);
  });
});
