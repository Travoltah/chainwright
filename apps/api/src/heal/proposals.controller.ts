/**
 * Proposed fixes from self-healing (build plan 12.4, ADR 0048 section 5): a project's proposals, and rejecting one.
 * Runs store them (`saveHealProposal`). Accepting one (12.4b) changes that target in the flow file, or in a pull
 * request for a project linked to GitHub (ADR 0031).
 */
import { Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { projectFlows, withDownloadLinks, type ArtifactStore } from '@chainwright/runs';
import type { HealProposalRow } from '@chainwright/store';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import { RequireAction } from '../auth/permissions.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { hashOf, readFlowSource, writeFlowSource } from '../projects/flow-file.js';
import { latestVersion, linked, saveAsPullRequest, type PullRequestView } from '../projects/flow-pull-requests.js';
import { findProject, UUID } from '../projects/lookup.js';
import { RepositorySync } from '../projects/repository.js';
import { applyTargetFix } from './fix.js';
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

/** What accepting a fix answers: the proposal, and where the change went. */
export interface AcceptedProposal {
  proposal: HealProposalView;
  change: {
    file: string;
    /** The flow file's hash after the change. */
    hash: string;
    /** For a project linked to GitHub: the commit and the pull request that carry the change; null otherwise. */
    commit: string | null;
    pullRequest: (PullRequestView & { opened: boolean }) | null;
  };
}

@Controller('projects/:projectId/heal-proposals')
export class HealProposalsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(ARTIFACT_STORE) private readonly artifacts: ArtifactStore | null,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(RepositorySync) private readonly repos: RepositorySync,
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

  /**
   * Changes the proposal's target in the flow file (12.4b): written directly, or as a commit and pull request for a
   * linked project. A file that no longer has the old target at that step makes the proposal stale; nothing is written.
   */
  @Post(':proposalId/accept')
  @HttpCode(200)
  @RequireAction('flows.write')
  async accept(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('proposalId') id: string): Promise<AcceptedProposal> {
    const project = await findProject(this.db, ref, principal);
    const row = await this.find(project.id, project.slug, id);
    if (row.status === 'accepted') {
      throw new ApiError(409, 'proposal_decided', `This fix was already accepted into ${row.flow_file}.`);
    }
    const file = row.flow_file;
    const repo = project.repo_provider ? linked(project) : undefined;
    let current: string | undefined;
    if (repo) current = await latestVersion(this.db, this.repos.host(repo.repo_provider), repo, principal.actor, file);
    else {
      const { folder, root } = await projectFlows(this.config, project);
      current = await readFlowSource(folder, root, file).then(
        (s) => s.content,
        (err: unknown) => {
          if (err instanceof ApiError && err.status === 404) return undefined;
          throw err;
        },
      );
    }
    const outcome = current === undefined ? { stale: `the flow file is gone` } : applyTargetFix(current, { stepId: row.step_id, action: row.action_index, from: row.from_target, to: row.to_target });
    if ('stale' in outcome) {
      await this.db.updateTable('heal_proposals').set({ status: 'stale', updated_at: new Date() }).where('id', '=', row.id).execute();
      throw new ApiError(
        409,
        'proposal_stale',
        `This fix no longer fits ${file}: ${outcome.stale}. Nothing was changed. Run the flow again; if the step still fails, it proposes a fix for the file as it is now.`,
      );
    }

    let change: AcceptedProposal['change'];
    const hash = hashOf(current ?? '');
    if (repo) {
      const saved = await saveAsPullRequest(this.db, this.repos.host(repo.repo_provider), repo, principal, { file, content: outcome.content, hash });
      const { labels: _labels, ...pullRequest } = saved.pullRequest;
      change = { file: saved.file, hash: saved.hash, commit: saved.commit, pullRequest };
    } else {
      const { folder, root } = await projectFlows(this.config, project);
      const { source } = await writeFlowSource(folder, root, file, outcome.content, hash);
      change = { file: source.file, hash: source.hash, commit: null, pullRequest: null };
    }

    const accepted = await this.db.transaction().execute(async (trx) => {
      const now = new Date();
      const updated = await trx
        .updateTable('heal_proposals')
        .set({ status: 'accepted', decided_by: principal.actor, decided_at: now, updated_at: now })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      // Other fixes still open for the same action no longer apply to the changed file.
      await trx
        .updateTable('heal_proposals')
        .set({ status: 'stale', updated_at: now })
        .where('project_id', '=', project.id)
        .where('flow_file', '=', file)
        .where('step_id', '=', row.step_id)
        .where('action_index', '=', row.action_index)
        .where('status', '=', 'proposed')
        .execute();
      await writeAudit(trx, principal, {
        action: 'heal.accept',
        targetType: 'heal_proposal',
        targetId: row.id,
        details: {
          project: project.slug,
          file,
          step: row.step_id,
          action: row.action_index,
          from: row.from_target,
          to: row.to_target,
          hash: change.hash,
          ...(change.pullRequest ? { repository: `${repo?.repo_owner}/${repo?.repo_name}`, pullRequest: change.pullRequest.number, commit: change.commit } : {}),
        },
      });
      return updated;
    });
    return { proposal: await this.view(accepted), change };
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
