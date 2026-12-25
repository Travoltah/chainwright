/**
 * Proposed fixes from self-healing (build plan 12.4, ADR 0048 section 5): a project's proposals, and rejecting one.
 * Runs store them (`saveHealProposal`); accepting one into the flow file comes in 12.4b.
 */
import { Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { withDownloadLinks, type ArtifactStore } from '@chainwright/runs';
import type { HealProposalRow } from '@chainwright/store';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import { RequireAction } from '../auth/permissions.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { findProject, UUID } from '../projects/lookup.js';
import { ARTIFACT_STORE } from '../runs/executor.js';
import { ZodPipe } from '../validation.js';

export const PROPOSAL_STATUSES = ['proposed', 'accepted', 'rejected', 'stale'] as const;

export const ListProposalsQuery = z.strictObject({
  /** Which proposals: one status, or all of them. Default: proposed, the ones waiting for review. */
  status: z.enum([...PROPOSAL_STATUSES, 'all']).optional(),
});
type ListProposalsQuery = z.infer<typeof ListProposalsQuery>;

export interface HealProposalView {
  id: string;
  file: string;
  stepId: string;
  /** The action's place in the step's actions, counting from 0. */
  action: number;
  from: unknown;
  to: unknown;
  description: string;
  score: number;
  evidence: string[];
  best: { description: string; score: number }[];
  status: (typeof PROPOSAL_STATUSES)[number];
  /** How many runs found it while it was open. */
  seen: number;
  firstRunId: string | null;
  lastRunId: string | null;
  /** A PNG of the element from its last passing run, base64: "before". */
  beforePicture: string | null;
  /** The failing page with the likely element outlined, with a download link when it is stored: "after". */
  after: unknown;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

@Controller('projects/:projectId/heal-proposals')
export class HealProposalsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(ARTIFACT_STORE) private readonly artifacts: ArtifactStore | null,
  ) {}

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(ListProposalsQuery, 'query string')) query: ListProposalsQuery,
  ): Promise<{ proposals: HealProposalView[] }> {
    const project = await findProject(this.db, ref, principal);
    const status = query.status ?? 'proposed';
    let select = this.db.selectFrom('heal_proposals').selectAll().where('project_id', '=', project.id);
    if (status !== 'all') select = select.where('status', '=', status);
    const rows = await select.orderBy('updated_at', 'desc').orderBy('id').limit(500).execute();
    return { proposals: await Promise.all(rows.map((r) => this.view(r))) };
  }

  @Post(':proposalId/reject')
  @HttpCode(200)
  @RequireAction('flows.write')
  async reject(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('proposalId') id: string): Promise<HealProposalView> {
    const project = await findProject(this.db, ref, principal);
    const row = await this.find(project.id, project.slug, id);
    if (row.status === 'rejected') return this.view(row);
    if (row.status === 'accepted') {
      throw new ApiError(409, 'proposal_decided', `This fix was already accepted into ${row.flow_file}. Change the flow file to undo it.`);
    }
    const rejected = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('heal_proposals')
        .set({ status: 'rejected', decided_by: principal.actor, decided_at: new Date(), updated_at: new Date() })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'heal.reject',
        targetType: 'heal_proposal',
        targetId: row.id,
        details: { project: project.slug, file: row.flow_file, step: row.step_id, action: row.action_index, to: row.to_target },
      });
      return updated;
    });
    return this.view(rejected);
  }

  private async find(projectId: string, slug: string, id: string): Promise<HealProposalRow> {
    const row = UUID.test(id) ? await this.db.selectFrom('heal_proposals').selectAll().where('project_id', '=', projectId).where('id', '=', id).executeTakeFirst() : undefined;
    if (!row) throw new ApiError(404, 'proposal_not_found', `Project "${slug}" has no proposed fix with id "${id}". List them with GET /v1/projects/${slug}/heal-proposals?status=all.`);
    return row;
  }

  private async view(r: HealProposalRow): Promise<HealProposalView> {
    const after = r.after_screenshot ? ((await withDownloadLinks([r.after_screenshot], this.artifacts ?? undefined)) as unknown[])[0] : null;
    return {
      id: r.id,
      file: r.flow_file,
      stepId: r.step_id,
      action: r.action_index,
      from: r.from_target,
      to: r.to_target,
      description: r.description,
      score: r.score,
      evidence: r.evidence,
      best: r.best,
      status: r.status,
      seen: r.seen,
      firstRunId: r.first_run_id,
      lastRunId: r.last_run_id,
      beforePicture: r.before_picture,
      after: after ?? null,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  }
}
