/**
 * Sample data for a new stack (slice 7.2) against a real Postgres (skipped unless CW_TEST_PG_HOST is set): the
 * Examples project and its public environment are added once, to an empty database whose tests folder is the
 * repository's examples folder, and the project's tests list and its environment is the one the examples use.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { parse } from 'yaml';
import { addSampleData, SAMPLE_ENVIRONMENT_CONFIG } from './sample-data.js';
import { pgSkip, startTestApi, type TestApi } from './test-support.js';

const EXAMPLES = fileURLToPath(new URL('../../../examples/', import.meta.url));
const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

describe('the sample environment', () => {
  it('is examples/env/public.yaml and examples/env/web.yaml together', async () => {
    const pub = parse(await readFile(join(EXAMPLES, 'env/public.yaml'), 'utf8')) as Record<string, unknown>;
    const web = parse(await readFile(join(EXAMPLES, 'env/web.yaml'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(SAMPLE_ENVIRONMENT_CONFIG, { env: pub.env, web: web.web });
  });
});

describe('sample data (integration)', { skip: pgSkip }, () => {
  let api: TestApi;

  before(async () => {
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: EXAMPLES });
  });
  after(async () => {
    await api?.close();
  });

  it('adds the Examples project and its public environment once, to an empty database', async () => {
    assert.deepEqual(await addSampleData(api.db, EXAMPLES), { added: true });
    assert.deepEqual(await addSampleData(api.db, EXAMPLES), { added: false, reason: 'the database already has projects' });

    const project = (await api.call('GET', '/v1/projects/examples', { token: OWNER })).body as { name: string; flowsPath: string };
    assert.equal(project.name, 'Examples');
    assert.equal(project.flowsPath, 'flows');
    const env = (await api.call('GET', '/v1/projects/examples/environments/public', { token: OWNER })).body as { env: unknown; web: unknown; secrets: string[] };
    assert.deepEqual({ env: env.env, web: env.web, secrets: env.secrets }, { ...SAMPLE_ENVIRONMENT_CONFIG, secrets: [] });
    const flows = (await api.call('GET', '/v1/projects/examples/flows', { token: OWNER })).body as { flows: { file: string }[] };
    assert.ok(flows.flows.some((f) => f.file === 'public-api-smoke.flow.yaml'));

    const audit = await api.db.selectFrom('audit_log').select(['actor', 'action']).where('actor', '=', 'system:sample-data').execute();
    assert.deepEqual(audit.map((a) => a.action).sort(), ['environment.create', 'project.create']);
  });

  it('adds nothing when the tests folder is not the examples folder', async () => {
    const other = await startTestApi({ bootstrapToken: OWNER });
    const empty = await mkdtemp(join(tmpdir(), 'cw-sample-'));
    try {
      const outcome = await addSampleData(other.db, empty);
      assert.equal(outcome.added, false);
      assert.match(outcome.added ? '' : outcome.reason, /is not the repository's examples folder/);
      assert.equal((await other.db.selectFrom('projects').select('id').execute()).length, 0);
    } finally {
      await other.close();
      await rm(empty, { recursive: true, force: true });
    }
  });
});
