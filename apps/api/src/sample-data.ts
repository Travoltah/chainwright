/**
 * Sample data for a new stack (build plan slice 7.2): with CW_SAMPLE_DATA=on (Docker Compose's default), the API
 * adds an "Examples" project and its "public" environment on its first start, so the studio has tests to list and
 * run straight away. It adds nothing when the database already has a project, or when the tests folder is not the
 * repository's examples folder.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAudit } from './audit.js';
import type { Db } from './db/database.js';
import { checkEnvironment } from './environments/content.js';

export const SAMPLE_PROJECT = { slug: 'examples', name: 'Examples', flowsPath: 'flows' } as const;
export const SAMPLE_ENVIRONMENT = 'public';

/**
 * The "public" environment: examples/env/public.yaml (the public test API) and examples/env/web.yaml (Playwright's
 * TodoMVC demo) together, so the public API and web examples run with one environment. No secrets.
 */
export const SAMPLE_ENVIRONMENT_CONFIG = {
  env: { baseUrl: 'https://dummyjson.com' },
  web: { baseUrl: 'https://demo.playwright.dev' },
};

/** A file that is only in the repository's examples folder, so its presence says that folder is mounted. */
const MARKER = 'public-api-smoke.flow.yaml';

export type SampleDataOutcome =
  | { added: true }
  | { added: false; reason: string };

export async function addSampleData(db: Db, flowsRoot: string): Promise<SampleDataOutcome> {
  const existing = await db.selectFrom('projects').select('id').limit(1).executeTakeFirst();
  if (existing) return { added: false, reason: 'the database already has projects' };
  const marker = await stat(join(flowsRoot, SAMPLE_PROJECT.flowsPath, MARKER)).catch(() => undefined);
  if (!marker?.isFile()) {
    return { added: false, reason: `the tests folder (${flowsRoot}) is not the repository's examples folder` };
  }
  const checked = checkEnvironment(SAMPLE_ENVIRONMENT_CONFIG);
  if (!checked.ok) throw new Error(`The sample environment is not valid: ${checked.issues.map((i) => i.message).join(' ')}`);
  const { config, secretNames } = checked.value;
  const system = { actor: 'system:sample-data' };

  return db.transaction().execute(async (trx) => {
    // Two API processes starting at once: only one adds the project; the other finds it and stops.
    const project = await trx
      .insertInto('projects')
      .values({ slug: SAMPLE_PROJECT.slug, name: SAMPLE_PROJECT.name, flows_path: SAMPLE_PROJECT.flowsPath })
      .onConflict((oc) => oc.column('slug').doNothing())
      .returningAll()
      .executeTakeFirst();
    if (!project) return { added: false, reason: `a project "${SAMPLE_PROJECT.slug}" already exists` } as const;
    const environment = await trx
      .insertInto('environments')
      .values({ project_id: project.id, name: SAMPLE_ENVIRONMENT, config: JSON.stringify(config), secret_names: secretNames })
      .returning('id')
      .executeTakeFirstOrThrow();
    await writeAudit(trx, system, {
      action: 'project.create',
      targetType: 'project',
      targetId: project.id,
      details: { ...SAMPLE_PROJECT, sampleData: true },
    });
    await writeAudit(trx, system, {
      action: 'environment.create',
      targetType: 'environment',
      targetId: environment.id,
      details: { project: SAMPLE_PROJECT.slug, name: SAMPLE_ENVIRONMENT, sections: Object.keys(config), secretNames, sampleData: true },
    });
    return { added: true } as const;
  });
}
