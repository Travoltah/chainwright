import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CompileRequest, CompileResult, StepCompiler } from '@chainwright/author';
import { authorDraft } from './author-draft.js';
import { hashOf, writeFlowSource } from './flow-file.js';

const DRAFT = [
  '# Written in the studio',
  'flow: Agent cash-out',
  'id: payments.cash-out',
  'data: datasets/agents.csv',
  'steps:',
  '  - id: check_balance',
  '    channel: api',
  '    intent: Read the wallet balance of ${data.msisdn} and check it is positive',
  '  - id: pay',
  '    channel: api',
  '    intent: Pay the agent',
  '',
].join('\n');

/**
 * Answers like the Author's model, in the order steps are compiled: the steps named in `ask` need more detail, the
 * rest compile. (Every prompt shows the whole flow, so the answer goes by the step being compiled.)
 */
class ScriptedCompiler implements StepCompiler {
  readonly model = 'scripted-model';
  readonly prompts: string[] = [];
  constructor(private readonly order: string[] = ['check_balance', 'pay'], private readonly ask = ['pay']) {}
  async compile(request: CompileRequest): Promise<CompileResult> {
    const step = this.order[this.prompts.length];
    this.prompts.push(request.userText);
    if (step !== undefined && this.ask.includes(step)) {
      return { status: 'needs_info', stepYaml: '', questions: ['How much should be paid, and to which agent?'], notes: '', confidence: 0.3, model: this.model };
    }
    return {
      status: 'compiled',
      stepYaml: 'request:\n  url: "${env.api}/wallets/${data.msisdn}"\nassert:\n  status: 200\n  body.balance: "gt:0"\n',
      questions: [],
      notes: 'Reads the wallet by MSISDN.',
      confidence: 0.9,
      model: this.model,
    };
  }
}

describe('saving flows from the studio', () => {
  let root: string;
  let folder: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'cw-flow-write-'));
    folder = join(root, 'flows');
    await mkdir(join(folder, 'payments', 'datasets'), { recursive: true });
    await writeFile(join(folder, 'payments', 'datasets', 'agents.csv'), 'msisdn,agent\n254700000001,40211\n');
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates a new flow, refuses to create it twice, and saves a change only over the version that was loaded', async () => {
    const created = await writeFlowSource(folder, root, 'payments/new/cash-out.flow.yaml', DRAFT, null);
    assert.equal(created.created, true);
    assert.equal(created.source.hash, hashOf(DRAFT));
    assert.equal(await readFile(join(folder, 'payments', 'new', 'cash-out.flow.yaml'), 'utf8'), DRAFT, 'folders are created as needed');
    await assert.rejects(writeFlowSource(folder, root, 'payments/new/cash-out.flow.yaml', DRAFT, null), (e: Error & { status?: number; code?: string }) => e.status === 409 && e.code === 'flow_exists');

    const changed = DRAFT.replace('Pay the agent', 'Pay agent 40211 the amount 500');
    const saved = await writeFlowSource(folder, root, 'payments/new/cash-out.flow.yaml', changed, created.source.hash);
    assert.equal(saved.created, false);
    await assert.rejects(
      writeFlowSource(folder, root, 'payments/new/cash-out.flow.yaml', DRAFT, created.source.hash),
      (e: Error & { status?: number; code?: string }) => e.status === 409 && e.code === 'flow_changed' && /Someone changed payments\/new\/cash-out\.flow\.yaml since you opened it/.test(e.message),
      "a save over someone else's change is refused",
    );
    assert.deepEqual((await readdir(join(folder, 'payments', 'new'))).filter((f) => f.endsWith('chainwright-tmp')), [], 'no temporary files are left');
  });

  it('saves only valid flows, inside the project folder', async () => {
    await assert.rejects(writeFlowSource(folder, root, 'bad.flow.yaml', 'flow: Bad\nsteps: 3\n', null), (e: Error & { status?: number; details?: { issues: { line: number | null }[] } }) => e.status === 400 && (e.details?.issues[0]?.line ?? 0) > 0);
    await assert.rejects(writeFlowSource(folder, root, '../outside.flow.yaml', DRAFT, null), (e: Error & { status?: number }) => e.status === 404);
    await assert.rejects(writeFlowSource(folder, root, 'notes.txt', DRAFT, null), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(writeFlowSource(folder, root, 'big.flow.yaml', `# ${'x'.repeat(1024 * 1024)}\n${DRAFT}`, null), (e: Error & { status?: number }) => e.status === 413);
  });

  it('refuses to write through a link that leads outside', async (t) => {
    await mkdir(join(root, 'elsewhere'), { recursive: true });
    try {
      await symlink(join(root, 'elsewhere'), join(folder, 'linked'), 'dir');
    } catch {
      t.skip('this system does not allow creating symbolic links');
      return;
    }
    await assert.rejects(writeFlowSource(folder, root, 'linked/x.flow.yaml', DRAFT, null), (e: Error & { status?: number }) => e.status === 404);
  });

  it('runs the Author on a draft without saving it, with the environment and dataset names (done when, API)', async () => {
    const compiler = new ScriptedCompiler();
    const outcome = await authorDraft(folder, root, { file: 'payments/cash-out.flow.yaml', content: DRAFT }, { envKeys: ['api'], secretNames: ['pin'] }, compiler);
    assert.equal(outcome.changed, true);
    assert.equal(outcome.model, 'scripted-model');
    assert.deepEqual(outcome.results.map((r) => [r.id, r.status]), [
      ['check_balance', 'compiled'],
      ['pay', 'needs_info'],
    ]);
    assert.deepEqual(outcome.results[1]?.questions, ['How much should be paid, and to which agent?']);
    assert.match(outcome.source, /# Written in the studio/, 'comments are kept');
    assert.match(outcome.source, /Compiled from the intent by Chainwright Author \(scripted-model\)/);
    assert.match(outcome.source, /url: \$\{env\.api\}\/wallets\/\$\{data\.msisdn\}/);
    assert.match(compiler.prompts[0] ?? '', /api/, 'the environment names reach the Author');
    assert.match(compiler.prompts[0] ?? '', /msisdn/, 'the dataset columns reach the Author');

    const one = await authorDraft(folder, root, { file: 'payments/cash-out.flow.yaml', content: DRAFT, stepIds: ['pay'] }, { envKeys: [], secretNames: [] }, new ScriptedCompiler(['pay']));
    assert.deepEqual(one.results.map((r) => r.id), ['pay'], 'one step at a time');
    await assert.rejects(authorDraft(folder, root, { file: 'x.flow.yaml', content: DRAFT, stepIds: ['nope'] }, { envKeys: [], secretNames: [] }, new ScriptedCompiler()), (e: Error & { status?: number }) => e.status === 400 && /No step with id "nope"/.test(e.message));
    await assert.rejects(authorDraft(folder, root, { file: 'x.flow.yaml', content: 'flow: X\nsteps: 3\n' }, { envKeys: [], secretNames: [] }, new ScriptedCompiler()), (e: Error & { status?: number }) => e.status === 400 && /Fix the flow's errors/.test(e.message));
  });
});
