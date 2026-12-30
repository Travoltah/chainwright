/**
 * Screenshot reviews and approved baselines (build plan 16.1b, ADR 0057). Runs through the API and the orchestrator
 * compare visual checks with the project's approved baselines (`StoredBaselines`). A check that fails opens a review
 * with the new screenshot, the baseline and the difference (`saveScreenshotReview`), or updates the one already there;
 * approving it makes the screenshot the baseline (in the API).
 */
import type { BaselineKey, Baselines, Evidence, VisualFailure } from '@chainwright/engine';
import type { Database, Db } from '@chainwright/store';
import { sql, type Transaction } from 'kysely';

/** The project's approved baselines, as the engine's `Baselines`. Runs never write them: people approve them. */
export class StoredBaselines implements Baselines {
  readonly howToApprove: string;
  readonly howToUpdate: string;

  constructor(
    private readonly db: Db,
    private readonly projectId: string,
    projectSlug: string,
  ) {
    const where = `GET /v1/projects/${projectSlug}/screenshot-reviews`;
    this.howToApprove = `Look at the screenshot in its review (${where}) and approve it to make it the baseline`;
    this.howToUpdate = `approve the screenshot's review (${where}) to make it the new baseline`;
  }

  async get(key: BaselineKey): Promise<Buffer | undefined> {
    const row = await this.db
      .selectFrom('screenshot_baselines')
      .select('png')
      .where('project_id', '=', this.projectId)
      .where('flow_file', '=', key.file)
      .where('flow_id', '=', key.flowId)
      .where('name', '=', key.name)
      .where('variant', '=', key.variant)
      .executeTakeFirst();
    return row ? Buffer.from(row.png, 'base64') : undefined;
  }
}

export interface ScreenshotPlace {
  runId: string;
  /** The flow file; steps of flows without a file get no review. */
  file: string | null;
  flowId: string;
  stepId: string;
}

/** The labels the web adapter gives a failed visual check's pictures. */
export const screenshotLabels = (name: string) => ({ screenshot: `Screenshot: ${name}`, baseline: `Baseline: ${name}`, difference: `Difference: ${name}` });

/**
 * Opens a review for a failed visual check, or updates the one for the same screenshot with this run's pictures; an
 * approved or dismissed one opens again, because the page still does not match. `evidence` is the step's evidence as
 * the engine returned it (pictures as base64). Returns whether a review was stored.
 */
export async function saveScreenshotReview(
  db: Db | Transaction<Database>,
  place: ScreenshotPlace,
  visual: VisualFailure | undefined,
  evidence: readonly Evidence[],
): Promise<boolean> {
  if (!visual || !place.file) return false;
  const labels = screenshotLabels(visual.name);
  const picture = (label: string): string | null => evidence.find((e) => e.kind === 'screenshot' && e.label === label)?.content ?? null;
  const screenshot = picture(labels.screenshot);
  if (!screenshot) return false;
  const run = await db.selectFrom('runs').select('project_id').where('id', '=', place.runId).executeTakeFirst();
  if (!run) return false;
  const values = {
    step_id: place.stepId,
    outcome: visual.outcome,
    ratio: visual.ratio,
    screenshot,
    baseline: picture(labels.baseline),
    difference: picture(labels.difference),
    last_run_id: place.runId,
  };
  await db
    .insertInto('screenshot_reviews')
    .values({ ...values, project_id: run.project_id, flow_file: place.file, flow_id: place.flowId, name: visual.name, variant: visual.variant, first_run_id: place.runId })
    .onConflict((oc) =>
      oc.constraint('screenshot_reviews_key').doUpdateSet({
        ...values,
        seen: sql<number>`case when screenshot_reviews.status = 'open' then screenshot_reviews.seen + 1 else 1 end`,
        status: 'open',
        decided_by: null,
        decided_at: null,
        updated_at: sql<Date>`now()`,
      }),
    )
    .execute();
  return true;
}
