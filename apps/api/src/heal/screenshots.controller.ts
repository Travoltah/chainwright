/**
 * Screenshot reviews (build plan 16.1b, ADR 0057): a project's failed visual checks, approving one (its screenshot
 * becomes the baseline later runs compare with) and dismissing one. Runs open them (`saveScreenshotReview`).
 *
 * - GET  /v1/projects/:projectId/screenshot-reviews                 open reviews, or `?status=` (Viewer)
 * - GET  /v1/projects/:projectId/screenshot-reviews/:id             one review, with its pictures (Viewer)
 * - POST /v1/projects/:projectId/screenshot-reviews/:id/approve     makes the screenshot the baseline (flows.write)
 * - POST /v1/projects/:projectId/screenshot-reviews/:id/dismiss     closes it without a new baseline (flows.write)
 */
import { Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import type { ScreenshotReviewRow } from '@chainwright/store';
import { sql } from 'kysely';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { findProject, UUID } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';

export const REVIEW_STATUSES = ['open', 'approved', 'dismissed'] as const;

export const ListScreenshotReviewsQuery = z.strictObject({
  /** Which reviews: one status, or all of them. Default: open, the ones waiting for a decision. */
  status: z.enum([...REVIEW_STATUSES, 'all']).optional(),
});
type ListScreenshotReviewsQuery = z.infer<typeof ListScreenshotReviewsQuery>;

export interface ScreenshotReviewView {
  id: string;
  file: string;
  flowId: string;
  stepId: string;
  /** The screenshot's name in `expect: { screenshot }`. */
  name: string;
  /** The browser it was taken in. */
  browser: string;
  /** `missing`: there was no baseline; `changed`: the screenshot differs from it. */
  outcome: 'missing' | 'changed';
  /** The share of pixels that differ; null when there was no baseline. */
  ratio: number | null;
  status: (typeof REVIEW_STATUSES)[number];
  /** How many runs failed this way while it was open. */
  seen: number;
  firstRunId: string | null;
  lastRunId: string | null;
  /** PNGs, base64: the new screenshot, the baseline it was compared with, and the difference (changes in red). */
  pictures: { screenshot: string; baseline: string | null; difference: string | null };
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

@Controller('projects/:projectId/screenshot-reviews')
export class ScreenshotReviewsController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(ListScreenshotReviewsQuery, 'query string')) query: ListScreenshotReviewsQuery,
  ): Promise<{ reviews: ScreenshotReviewView[] }> {
    const project = await findProject(this.db, ref, principal);
    const status = query.status ?? 'open';
    let select = this.db.selectFrom('screenshot_reviews').selectAll().where('project_id', '=', project.id);
    if (status !== 'all') select = select.where('status', '=', status);
    const rows = await select.orderBy('updated_at', 'desc').orderBy('id').limit(100).execute();
    return { reviews: rows.map(view) };
  }

  @Get(':reviewId')
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('reviewId') id: string): Promise<ScreenshotReviewView> {
    const project = await findProject(this.db, ref, principal);
    return view(await this.find(project.id, project.slug, id));
  }

  /** Makes the review's screenshot the project's baseline for its flow, screenshot and browser. */
  @Post(':reviewId/approve')
  @HttpCode(200)
  @RequireAction('flows.write')
  async approve(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('reviewId') id: string): Promise<ScreenshotReviewView> {
    const project = await findProject(this.db, ref, principal);
    const row = await this.find(project.id, project.slug, id);
    if (row.status === 'approved') return view(row);
    const approved = await this.db.transaction().execute(async (trx) => {
      const now = new Date();
      await trx
        .insertInto('screenshot_baselines')
        .values({
          project_id: project.id,
          flow_file: row.flow_file,
          flow_id: row.flow_id,
          name: row.name,
          variant: row.variant,
          png: row.screenshot,
          approved_by: principal.actor,
          approved_at: now,
          review_id: row.id,
        })
        .onConflict((oc) => oc.constraint('screenshot_baselines_key').doUpdateSet({ png: row.screenshot, approved_by: principal.actor, approved_at: now, review_id: row.id }))
        .execute();
      const updated = await trx
        .updateTable('screenshot_reviews')
        .set({ status: 'approved', decided_by: principal.actor, decided_at: now, updated_at: sql<Date>`now()` })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'screenshot.approve',
        targetType: 'screenshot_review',
        targetId: row.id,
        details: { project: project.slug, file: row.flow_file, flow: row.flow_id, screenshot: row.name, browser: row.variant, outcome: row.outcome, run: row.last_run_id },
      });
      return updated;
    });
    return view(approved);
  }

  /** Closes the review without changing the baseline: the next run that still differs opens it again. */
  @Post(':reviewId/dismiss')
  @HttpCode(200)
  @RequireAction('flows.write')
  async dismiss(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('reviewId') id: string): Promise<ScreenshotReviewView> {
    const project = await findProject(this.db, ref, principal);
    const row = await this.find(project.id, project.slug, id);
    if (row.status === 'dismissed') return view(row);
    if (row.status === 'approved') {
      throw new ApiError(409, 'review_decided', `This screenshot was already approved as the baseline of "${row.name}". A later run that differs opens the review again.`);
    }
    const dismissed = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('screenshot_reviews')
        .set({ status: 'dismissed', decided_by: principal.actor, decided_at: new Date(), updated_at: sql<Date>`now()` })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'screenshot.dismiss',
        targetType: 'screenshot_review',
        targetId: row.id,
        details: { project: project.slug, file: row.flow_file, flow: row.flow_id, screenshot: row.name, browser: row.variant },
      });
      return updated;
    });
    return view(dismissed);
  }

  private async find(projectId: string, slug: string, id: string): Promise<ScreenshotReviewRow> {
    const row = UUID.test(id) ? await this.db.selectFrom('screenshot_reviews').selectAll().where('project_id', '=', projectId).where('id', '=', id).executeTakeFirst() : undefined;
    if (!row) throw new ApiError(404, 'review_not_found', `Project "${slug}" has no screenshot review with id "${id}". List them with GET /v1/projects/${slug}/screenshot-reviews?status=all.`);
    return row;
  }
}

function view(r: ScreenshotReviewRow): ScreenshotReviewView {
  return {
    id: r.id,
    file: r.flow_file,
    flowId: r.flow_id,
    stepId: r.step_id,
    name: r.name,
    browser: r.variant,
    outcome: r.outcome,
    ratio: r.ratio,
    status: r.status,
    seen: r.seen,
    firstRunId: r.first_run_id,
    lastRunId: r.last_run_id,
    pictures: { screenshot: r.screenshot, baseline: r.baseline, difference: r.difference },
    decidedBy: r.decided_by,
    decidedAt: r.decided_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
