import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import { writeAudit } from '../audit.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import { RequireAction } from '../auth/permissions.js';
import type { Db } from '../db/database.js';
import type { DataSet } from '../db/types.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { findProject } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { checkDataSet, DATA_SET_NAME_RULE, DataSetBody, isDataSetName } from './content.js';

/** A data set without its rows, as listed. */
export interface DataSetSummary {
  id: string;
  name: string;
  rowCount: number;
  columns: string[];
  /** The secrets its rows refer to with `secret:<name>`. Never values. */
  secrets: string[];
  /** sha256 of the rows; runs record it in `selection.dataSets`. */
  hash: string;
  createdAt: string;
  updatedAt: string;
  /** Rows leased now by flows that use the data set as a pool (`data: { pool: name }`, ADR 0047). */
  leased: number;
}

/** A row of a pool held by a flow run (build plan 11.5). */
export interface PoolLeaseView {
  id: string;
  rowKey: string;
  rowLabel: string;
  runId: string;
  flowFile: string;
  leasedAt: string;
  /** Renewed every minute while the flow runs; after this time another run may take the row. */
  expiresAt: string;
  expired: boolean;
}

export interface DataSetView extends DataSetSummary {
  rows: Record<string, unknown>[];
}

type Summary = Omit<DataSet, 'rows'>;

function summaryOf(d: Summary, leased = 0): DataSetSummary {
  return {
    id: d.id,
    name: d.name,
    rowCount: d.row_count,
    columns: d.columns,
    secrets: d.secret_names,
    hash: d.content_hash,
    createdAt: d.created_at.toISOString(),
    updatedAt: d.updated_at.toISOString(),
    leased,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkName(name: string): void {
  if (!isDataSetName(name)) throw new ApiError(400, 'invalid_request', `"${name}" is not a valid data set name. ${DATA_SET_NAME_RULE}.`);
}

/**
 * /v1/projects/:projectId/data-sets (build plan 11.3b, ADR 0047): named rows that flows use with
 * `data: { set: name }`. Viewers read them; Authors change them. Secret values are refused.
 */
@Controller('projects/:projectId/data-sets')
export class DataSetsController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<{ dataSets: DataSetSummary[] }> {
    const project = await findProject(this.db, ref, principal);
    const rows = await this.db
      .selectFrom('data_sets')
      .select(['id', 'project_id', 'name', 'columns', 'row_count', 'content_hash', 'secret_names', 'created_at', 'updated_at'])
      .where('project_id', '=', project.id)
      .orderBy('name')
      .execute();
    const leased = await this.leasedCounts(project.id);
    return { dataSets: rows.map((r) => summaryOf(r, leased.get(r.name) ?? 0)) };
  }

  @Get(':name')
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('name') name: string): Promise<DataSetView> {
    const project = await findProject(this.db, ref, principal);
    const set = await this.find(project.id, project.slug, name);
    return { ...summaryOf(set, (await this.leasedCounts(project.id, name)).get(name) ?? 0), rows: set.rows };
  }

  /** The rows of this pool held now, and leases that expired without being taken over (build plan 11.5). */
  @Get(':name/leases')
  async leases(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('name') name: string): Promise<{ leases: PoolLeaseView[] }> {
    const project = await findProject(this.db, ref, principal);
    await this.find(project.id, project.slug, name);
    const rows = await this.db
      .selectFrom('pool_leases')
      .select(['id', 'row_key', 'row_label', 'run_id', 'flow_file', 'leased_at', 'expires_at', sql<boolean>`expires_at < now()`.as('expired')])
      .where('project_id', '=', project.id)
      .where('pool', '=', name)
      .orderBy('leased_at')
      .execute();
    return {
      leases: rows.map((l) => ({
        id: l.id,
        rowKey: l.row_key,
        rowLabel: l.row_label,
        runId: l.run_id,
        flowFile: l.flow_file,
        leasedAt: l.leased_at.toISOString(),
        expiresAt: l.expires_at.toISOString(),
        expired: l.expired,
      })),
    };
  }

  /**
   * Releases a lease by hand, for a row held by a run that is stuck. Another run may then take the row at once, even
   * while the run that held it is still going.
   */
  @Delete(':name/leases/:leaseId')
  @RequireAction('dataSets.write')
  @HttpCode(204)
  async release(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('name') name: string,
    @Param('leaseId') leaseId: string,
  ): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const notHeld = (): ApiError =>
      new ApiError(
        404,
        'lease_not_found',
        `No lease ${leaseId} is held on the pool "${name}" in project "${project.slug}". It may have been released when its run ended. See the leases with GET /v1/projects/${project.slug}/data-sets/${name}/leases.`,
      );
    if (!UUID.test(leaseId)) throw notHeld();
    await this.db.transaction().execute(async (trx) => {
      const removed = await trx
        .deleteFrom('pool_leases')
        .where('id', '=', leaseId)
        .where('project_id', '=', project.id)
        .where('pool', '=', name)
        .returning(['row_key', 'run_id', 'flow_file'])
        .executeTakeFirst();
      if (!removed) throw notHeld();
      await writeAudit(trx, principal, {
        action: 'pool_lease.release',
        targetType: 'pool_lease',
        targetId: leaseId,
        details: { project: project.slug, pool: name, rowKey: removed.row_key, runId: removed.run_id, flowFile: removed.flow_file },
      });
    });
  }

  /** Creates the data set (201) or replaces all of its rows (200). */
  @Put(':name')
  @RequireAction('dataSets.write')
  async put(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('name') name: string,
    @Body(new ZodPipe(DataSetBody)) body: DataSetBody,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DataSetView> {
    checkName(name);
    const project = await findProject(this.db, ref, principal);
    const checked = checkDataSet(name, body);
    if (!checked.ok) {
      const summary = checked.issues.map((i) => i.message).join(' ');
      throw new ApiError(
        400,
        checked.code,
        checked.code === 'secret_value'
          ? `The data set contains secret values, which Chainwright never stores. ${summary}`
          : `The data set is not valid. ${summary}`,
        { issues: checked.issues },
      );
    }
    const { rows, columns, hash, secretNames } = checked.value;
    const values = { rows: JSON.stringify(rows), columns, row_count: rows.length, content_hash: hash, secret_names: secretNames };

    const { saved, created } = await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('data_sets')
        .select('id')
        .where('project_id', '=', project.id)
        .where('name', '=', name)
        .forUpdate()
        .executeTakeFirst();
      const row = existing
        ? await trx.updateTable('data_sets').set({ ...values, updated_at: sql<Date>`now()` }).where('id', '=', existing.id).returningAll().executeTakeFirstOrThrow()
        : await trx
            .insertInto('data_sets')
            .values({ project_id: project.id, name, ...values })
            // Two requests creating the same data set at once: the second one replaces the first.
            .onConflict((oc) => oc.constraint('data_sets_project_name').doUpdateSet({ ...values, updated_at: sql<Date>`now()` }))
            .returningAll()
            .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: existing ? 'data_set.update' : 'data_set.create',
        targetType: 'data_set',
        targetId: row.id,
        details: { project: project.slug, name, rows: rows.length, columns, hash, secretNames },
      });
      return { saved: row, created: !existing };
    });
    res.status(created ? 201 : 200);
    return { ...summaryOf(saved), rows: saved.rows };
  }

  @Delete(':name')
  @RequireAction('dataSets.write')
  @HttpCode(204)
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('name') name: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const set = await this.find(project.id, project.slug, name);
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('data_sets').where('id', '=', set.id).execute();
      await writeAudit(trx, principal, {
        action: 'data_set.delete',
        targetType: 'data_set',
        targetId: set.id,
        details: { project: project.slug, name },
      });
    });
  }

  /** Rows leased now, by pool name. */
  private async leasedCounts(projectId: string, pool?: string): Promise<Map<string, number>> {
    let query = this.db
      .selectFrom('pool_leases')
      .select(['pool', sql<number>`count(*)::int`.as('n')])
      .where('project_id', '=', projectId)
      .where('expires_at', '>=', sql<Date>`now()`);
    if (pool !== undefined) query = query.where('pool', '=', pool);
    const rows = await query.groupBy('pool').execute();
    return new Map(rows.map((r) => [r.pool, r.n]));
  }

  private async find(projectId: string, slug: string, name: string): Promise<DataSet> {
    const set = await this.db.selectFrom('data_sets').selectAll().where('project_id', '=', projectId).where('name', '=', name).executeTakeFirst();
    if (!set) {
      throw new ApiError(
        404,
        'data_set_not_found',
        `No data set "${name}" in project "${slug}". See the data sets with GET /v1/projects/${slug}/data-sets, or upload it with PUT /v1/projects/${slug}/data-sets/${name}.`,
      );
    }
    return set;
  }
}
