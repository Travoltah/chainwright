/**
 * Proposed fixes from self-healing (build plan 12.4, ADR 0048 section 5). Each heal candidate a run finds becomes a
 * proposal for its project, flow file, step, action and new target, or updates the one already there: an open one
 * counts the run (`seen`), an accepted or stale one opens again, and a rejected one stays rejected. People review
 * them in the API (and the studio, 12.4c); a rejected fix is not proposed again, and `heal: use` does not use it.
 */
import { targetKey, type HealResult } from '@chainwright/engine';
import type { Db, Database } from '@chainwright/store';
import { sql, type Transaction } from 'kysely';
import type { StoredEvidence } from './artifacts.js';

/** The label of the screenshot with the candidate outlined, the "after" picture of a proposal. */
export const AFTER_LABEL = 'Likely fix outlined';

export interface ProposalPlace {
  runId: string;
  /** The flow file of the step; steps of flows without a file get no proposals. */
  file: string | null;
  stepId: string;
}

/**
 * Stores the step's heal candidate as a proposal, or updates the one for the same fix. Carried heals (an earlier
 * step found them) add nothing. `evidence` is the step's stored evidence, which holds the "after" screenshot.
 * Returns whether a proposal was stored or updated.
 */
export async function saveHealProposal(db: Db | Transaction<Database>, place: ProposalPlace, heal: HealResult | undefined, evidence: readonly StoredEvidence[]): Promise<boolean> {
  const candidate = heal?.candidate;
  if (!place.file || !heal || !candidate || heal.carried) return false;
  const run = await db.selectFrom('runs').select('project_id').where('id', '=', place.runId).executeTakeFirst();
  if (!run) return false;
  const before = await db
    .selectFrom('element_fingerprints')
    .select('picture')
    .where('project_id', '=', run.project_id)
    .where('flow_file', '=', place.file)
    .where('step_id', '=', place.stepId)
    .where('action_index', '=', heal.action)
    .executeTakeFirst();
  const after = evidence.find((e) => e['kind'] === 'screenshot' && e['label'] === AFTER_LABEL) ?? null;
  const values = {
    from_target: JSON.stringify(heal.from),
    description: candidate.description,
    score: candidate.score,
    evidence: JSON.stringify(candidate.evidence),
    best: JSON.stringify(heal.best),
    before_picture: before?.picture ?? null,
    after_screenshot: after ? JSON.stringify(after) : null,
    last_run_id: place.runId,
  };
  const stored = await db
    .insertInto('heal_proposals')
    .values({
      ...values,
      project_id: run.project_id,
      flow_file: place.file,
      step_id: place.stepId,
      action_index: heal.action,
      to_target: JSON.stringify(candidate.target),
      to_key: targetKey(candidate.target),
      first_run_id: place.runId,
    })
    .onConflict((oc) =>
      oc
        .constraint('heal_proposals_fix')
        .doUpdateSet({
          ...values,
          seen: sql<number>`case when heal_proposals.status = 'proposed' then heal_proposals.seen + 1 else 1 end`,
          status: 'proposed',
          decided_by: null,
          decided_at: null,
          updated_at: sql<Date>`now()`,
        })
        // A rejected fix stays rejected and an accepted one accepted, whatever finds it (a linked project keeps
        // failing until its pull request is merged).
        .where('heal_proposals.status', 'not in', ['rejected', 'accepted']),
    )
    .returning('id')
    .executeTakeFirst();
  return stored !== undefined;
}

/** The fixes people rejected for one action of a step, as `targetKey` gives them. */
export async function rejectedFixes(db: Db, projectId: string, place: { file: string; stepId: string; action: number }): Promise<string[]> {
  const rows = await db
    .selectFrom('heal_proposals')
    .select('to_key')
    .where('project_id', '=', projectId)
    .where('flow_file', '=', place.file)
    .where('step_id', '=', place.stepId)
    .where('action_index', '=', place.action)
    .where('status', '=', 'rejected')
    .execute();
  return rows.map((r) => r.to_key);
}
