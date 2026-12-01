import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MAX_FLOW_BYTES, readFlowSource } from './flow-file.js';

const CASH_OUT = [
  'flow: Agent cash-out',
  'id: payments.cash-out',
  'description: Customer withdraws cash at an agent.',
  'requirement: JIRA:PAY-412',
  'tags: [payments, smoke]',
  'setup:',
  '  - id: balance_before',
  '    channel: api',
  '    request: { url: "${env.api}/wallets/1" }',
  'steps:',
  '  - id: withdraw',
  '    name: Withdraw 500 at agent 40211',
  '    channel: api',
  '    intent: Withdraw 500 and check it succeeds',
  '',
].join('\n');

describe('reading one flow file for the flow view', () => {
  let root: string;
  let folder: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'cw-flow-file-'));
    folder = join(root, 'flows');
    await mkdir(join(folder, 'payments'), { recursive: true });
    await writeFile(join(folder, 'payments', 'cash-out.flow.yaml'), CASH_OUT);
    await writeFile(join(folder, 'broken.flow.yaml'), 'flow: Broken\nid: broken\nsteps:\n  - id: Bad-Id\n    channel: api\n');
    await writeFile(join(folder, 'notes.txt'), 'not a flow');
    await writeFile(join(root, 'outside.flow.yaml'), 'flow: Outside\nid: outside\nsteps: []\n');
    await writeFile(join(folder, 'huge.flow.yaml'), `# ${'x'.repeat(MAX_FLOW_BYTES)}\n`);
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns the text, what the flow contains and an outline of its steps with their lines', async () => {
    const source = await readFlowSource(folder, root, 'payments/cash-out.flow.yaml');
    assert.equal(source.file, 'payments/cash-out.flow.yaml');
    assert.equal(source.content, CASH_OUT);
    assert.equal(source.description, 'Customer withdraws cash at an agent.');
    assert.equal(source.requirement, 'JIRA:PAY-412');
    assert.deepEqual(source.listing, { file: 'payments/cash-out.flow.yaml', id: 'payments.cash-out', name: 'Agent cash-out', tags: ['payments', 'smoke'], channels: ['api'], steps: 2, rows: null, issues: [] });
    assert.deepEqual(source.outline, [
      { phase: 'setup', id: 'balance_before', name: null, channel: 'api', intent: null, line: 7 },
      { phase: 'steps', id: 'withdraw', name: 'Withdraw 500 at agent 40211', channel: 'api', intent: 'Withdraw 500 and check it succeeds', line: 11 },
    ]);
    assert.equal((await readFlowSource(folder, root, 'payments\\cash-out.flow.yaml')).file, 'payments/cash-out.flow.yaml', 'Windows separators');
  });

  it('returns a broken flow with its issues and their lines, so the studio can show them inline', async () => {
    const source = await readFlowSource(folder, root, 'broken.flow.yaml');
    assert.equal('invalid' in source.listing, true);
    assert.deepEqual(source.outline, []);
    const issue = source.listing.issues.find((i) => i.path.startsWith('steps[0].id'));
    assert.ok(issue, JSON.stringify(source.listing.issues));
    assert.equal(issue.line, 4);
    assert.match(issue.message, /Step ids start with a lowercase letter/);
  });

  it('refuses anything that is not a flow file inside the project folder', async () => {
    const fails = async (file: string, status: number, message: RegExp) =>
      assert.rejects(readFlowSource(folder, root, file), (e: Error & { status?: number }) => e.status === status && message.test(e.message));
    await fails('../outside.flow.yaml', 404, /There is no flow file \.\.\/outside\.flow\.yaml in this project/);
    await fails('payments/../../outside.flow.yaml', 404, /no flow file/);
    await fails(join(root, 'outside.flow.yaml'), 400, /path inside the project folder/);
    await fails('C:/Windows/win.flow.yaml', 400, /path inside the project folder/);
    await fails('notes.txt', 400, /notes\.txt is not a flow file/);
    await fails('missing.flow.yaml', 404, /no flow file missing\.flow\.yaml/);
    await fails('huge.flow.yaml', 413, /up to 1 MB/);
  });

  it('refuses a link that leads outside the project folder', async (t) => {
    try {
      await symlink(join(root, 'outside.flow.yaml'), join(folder, 'link.flow.yaml'));
    } catch {
      t.skip('this system does not allow creating symbolic links');
      return;
    }
    await assert.rejects(readFlowSource(folder, root, 'link.flow.yaml'), (e: Error & { status?: number }) => e.status === 404);
  });
});
