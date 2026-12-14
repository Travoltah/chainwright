/**
 * Demo Jira, the demo's local stand-in for Jira (slice 7.1c), driven by Chainwright's own Jira client and
 * connector, so the stand-in answers what the real connector sends.
 */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { JiraClient, JiraError } from '@chainwright/jira';
import { adfToHtml, adfToText, DEMO_JIRA_EMAIL, DemoJira } from './jira.js';

const TOKEN = 'demo-jira-token-for-tests';

describe('Demo Jira', () => {
  let jira: DemoJira;
  let server: Server;
  let site = '';

  before(async () => {
    jira = new DemoJira({ email: DEMO_JIRA_EMAIL, token: TOKEN });
    server = jira.server();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const client = (token = TOKEN): JiraClient => new JiraClient({ site, email: DEMO_JIRA_EMAIL, token });
  const doc = (...paragraphs: unknown[][]) => ({ type: 'doc', version: 1, content: paragraphs.map((content) => ({ type: 'paragraph', content })) });

  it('answers the checks Chainwright makes before linking, and refuses a wrong token', async () => {
    assert.equal((await client().myself()).displayName, 'Chainwright (demo)');
    assert.deepEqual(await client().project('DM'), { key: 'DM', name: 'Demo Money', issueTypes: ['Bug', 'Task', 'Story'] });
    await assert.rejects(client().project('PAY'), (e: unknown) => e instanceof JiraError && e.code === 'jira_project_not_found');
    await assert.rejects(client('wrong').myself(), (e: unknown) => e instanceof JiraError && e.code === 'jira_auth');
  });

  it('files an issue, finds it while it is open, takes comments, and shows it as a page', async () => {
    const description = doc(
      [{ type: 'text', text: 'Step verify_db failed: rows[0].balance: expected to be 4490, got 4480' }],
      [{ type: 'text', text: 'Open the run in Chainwright', marks: [{ type: 'link', attrs: { href: 'http://localhost:3001/projects/demo/runs/r1' } }] }],
    );
    const filed = await client().createIssue({ projectKey: 'DM', issueType: 'Bug', summary: 'Agent cash-out fails at "verify_db"', description, labels: ['chainwright', 'demo'] } as never);
    assert.deepEqual(filed, { key: 'DM-1', url: `${site}/browse/DM-1` });
    assert.equal((await client().findOpen('DM', 'demo'))?.key, 'DM-1');
    assert.equal(await client().findOpen('DM', 'other'), undefined);

    await client().comment('DM-1', doc([{ type: 'text', text: 'Failed again in run r2.' }]) as never);
    assert.equal((await client().comments('DM-1')).length, 1);

    const list = await (await fetch(`${site}/`)).text();
    assert.match(list, /<a href="\/browse\/DM-1">DM-1<\/a><\/td><td>Agent cash-out fails at &#34;verify_db&#34;<\/td><td class="todo">To Do<\/td><td>1<\/td>/);
    const page = await (await fetch(`${site}/browse/DM-1`)).text();
    assert.match(page, /expected to be 4490, got 4480/);
    assert.match(page, /<a href="http:\/\/localhost:3001\/projects\/demo\/runs\/r1">Open the run in Chainwright<\/a>/);
    assert.match(page, /Failed again in run r2\./);
    assert.match(page, /Mark as done/);
  });

  it('stops finding an issue once it is marked done, so the next failure files a new one', async () => {
    const res = await fetch(`${site}/browse/DM-1/done`, { method: 'POST', redirect: 'manual' });
    assert.equal(res.status, 303);
    assert.equal(jira.list()[0]?.status, 'Done');
    assert.equal(await client().findOpen('DM', 'demo'), undefined);
    const next = await client().createIssue({ projectKey: 'DM', issueType: 'Bug', summary: 'Fails again', description: doc(), labels: ['demo'] } as never);
    assert.equal(next.key, 'DM-2');
  });

  it('renders only safe links and escapes text', () => {
    const html = adfToHtml(
      doc([
        { type: 'text', text: '<script>x</script>' },
        { type: 'text', text: 'bad', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
      ]),
    );
    assert.equal(html, '<p>&#60;script&#62;x&#60;/script&#62;bad</p>');
    assert.equal(adfToText(doc([{ type: 'text', text: 'a' }], [{ type: 'text', text: 'b' }])), 'a\nb');
  });
});
