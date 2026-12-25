/**
 * Element fingerprints in the control plane (build plan 12.2, ADR 0048). Each passing web step's fingerprints replace
 * the ones stored for the same project, flow file, step and action, so the table always holds the latest picture of
 * every element the project's web steps use. Healing (12.3) reads them.
 */
import type { ElementFingerprint, Healer } from '@chainwright/engine';
import type { Db } from '@chainwright/store';
import { sql } from 'kysely';

export interface FingerprintPlace {
  runId: string;
  /** The flow file the step belongs to; steps of flows without a file have no fingerprints. */
  file: string | null;
  stepId: string;
}

/**
 * Stores a passing step's fingerprints, one row per action, replacing older ones. A stored embedding is kept while
 * the fingerprint is unchanged and dropped when it changes, so it never describes an older element. Returns how many
 * were stored.
 */
export async function saveFingerprints(db: Db, place: FingerprintPlace, fingerprints: readonly ElementFingerprint[] | undefined): Promise<number> {
  if (!place.file || !fingerprints?.length) return 0;
  const run = await db.selectFrom('runs').select(['project_id', 'environment_name']).where('id', '=', place.runId).executeTakeFirst();
  if (!run) return 0;
  // A step that ran its action twice (not possible today, but cheap to guard) keeps the last fingerprint.
  const byAction = new Map(fingerprints.map((f) => [f.action, f]));
  const file = place.file;
  const rows = [...byAction.values()].map(({ picture, ...fingerprint }) => ({
    project_id: run.project_id,
    flow_file: file,
    step_id: place.stepId,
    action_index: fingerprint.action,
    fingerprint: JSON.stringify(fingerprint),
    picture: picture ?? null,
    run_id: place.runId,
    environment: run.environment_name,
  }));
  await db
    .insertInto('element_fingerprints')
    .values(rows)
    .onConflict((oc) =>
      oc.constraint('element_fingerprints_place').doUpdateSet({
        embedding: sql`case when element_fingerprints.fingerprint = excluded.fingerprint then element_fingerprints.embedding end`,
        embedding_model: sql`case when element_fingerprints.fingerprint = excluded.fingerprint then element_fingerprints.embedding_model end`,
        fingerprint: (eb) => eb.ref('excluded.fingerprint'),
        picture: (eb) => eb.ref('excluded.picture'),
        run_id: (eb) => eb.ref('excluded.run_id'),
        environment: (eb) => eb.ref('excluded.environment'),
        captured_at: sql<Date>`now()`,
      }),
    )
    .execute();
  return rows.length;
}

/** The healer of a project's runs (ADR 0048): it reads the fingerprints its earlier passing runs stored. */
export class StoredFingerprints implements Healer {
  constructor(
    private readonly db: Db,
    private readonly projectId: string,
  ) {}

  async fingerprint(place: { file: string; stepId: string; action: number }): Promise<ElementFingerprint | undefined> {
    const row = await this.db
      .selectFrom('element_fingerprints')
      .select('fingerprint')
      .where('project_id', '=', this.projectId)
      .where('flow_file', '=', place.file)
      .where('step_id', '=', place.stepId)
      .where('action_index', '=', place.action)
      .executeTakeFirst();
    return row ? (row.fingerprint as unknown as ElementFingerprint) : undefined;
  }
}
