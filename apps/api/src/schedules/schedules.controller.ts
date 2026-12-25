/**
 * Schedules (build plan slice 2.8, ADR 0019): runs that start on a cron expression. Each schedule is a row in
 * `schedules` and a Temporal schedule with the same id. When it fires, the orchestrator's scheduledRun workflow
 * stores a fresh run from the schedule's selection and runs it, so schedules need CW_RUN_EXECUTOR=temporal.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Logger, Optional, Param, Patch, Post } from '@nestjs/common';
import { ScheduleNotFoundError, ScheduleOverlapPolicy, type Client, type ScheduleOptionsStartWorkflowAction, type ScheduleUpdateOptions, type Workflow } from '@temporalio/client';
import { projectFlows, QUEUES, WORKFLOWS, type ScheduledRunInput } from '@chainwright/runs';
import { sql } from 'kysely';
import { HEAL_MODES, MAX_PARALLEL_FLOWS, type HealMode } from '@chainwright/engine';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import { RequireAction } from '../auth/permissions.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { Project, Run, Schedule } from '../db/types.js';
import { ENVIRONMENT_NAME } from '../environments/content.js';
import { findEnvironment } from '../environments/lookup.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { findProject, isUniqueViolation, UUID } from '../projects/lookup.js';
import { prepareRun, RelativePath } from '../runs/selection.js';
import { TEMPORAL_CLIENT } from '../runs/temporal-executor.js';
import { ZodPipe } from '../validation.js';
import { cronProblem, timezoneProblem } from './cron.js';

const Cron = z.string().trim().max(200).superRefine((v, ctx) => {
  const problem = cronProblem(v);
  if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem.replace(/\.$/, '') });
});
const TimeZone = z.string().trim().min(1).max(64).superRefine((v, ctx) => {
  const problem = timezoneProblem(v);
  if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem.replace(/\.$/, '') });
});
const ScheduleName = z
  .string()
  .regex(ENVIRONMENT_NAME, 'name is 1 to 63 letters, digits, dots, dashes or underscores, starting with a letter or digit, for example nightly-smoke');

const selectionFields = {
  /** Files or folders inside the project's flows folder. Default: the whole folder. */
  paths: z.array(RelativePath).min(1).max(100),
  tags: z.array(z.string()).max(20),
  excludeTags: z.array(z.string()).max(20),
  failFast: z.boolean(),
  /** How many flows may run at the same time (ADR 0036). */
  parallelFlows: z.number().int().min(1).max(MAX_PARALLEL_FLOWS),
  /** What web actions do when their element is missing (ADR 0048), over the environment's web.heal. */
  heal: z.enum(HEAL_MODES as [HealMode, ...HealMode[]]),
};

/** Body of `POST /v1/projects/:projectId/schedules`. */
export const CreateScheduleBody = z.strictObject({
  name: ScheduleName,
  /** Five fields: minute, hour, day of month, month, day of week. */
  cron: Cron,
  /** IANA time zone the cron expression is read in. Default UTC. */
  timezone: TimeZone.optional(),
  /** Environment name, looked up when the schedule fires. */
  environment: z.string().min(1).optional(),
  paths: selectionFields.paths.optional(),
  tags: selectionFields.tags.optional(),
  excludeTags: selectionFields.excludeTags.optional(),
  failFast: selectionFields.failFast.optional(),
  parallelFlows: selectionFields.parallelFlows.optional(),
  heal: selectionFields.heal.optional(),
  /** Create it paused: it starts runs only when triggered. */
  paused: z.boolean().optional(),
});
export type CreateScheduleBody = z.infer<typeof CreateScheduleBody>;

/** Body of `PATCH /v1/projects/:projectId/schedules/:scheduleId`. Fields left out keep their value; null clears. */
export const UpdateScheduleBody = z
  .strictObject({
    cron: Cron.optional(),
    timezone: TimeZone.optional(),
    environment: z.string().min(1).nullable().optional(),
    paths: selectionFields.paths.nullable().optional(),
    tags: selectionFields.tags.optional(),
    excludeTags: selectionFields.excludeTags.optional(),
    failFast: selectionFields.failFast.optional(),
    parallelFlows: selectionFields.parallelFlows.optional(),
    heal: selectionFields.heal.nullable().optional(),
    paused: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change: cron, timezone, environment, paths, tags, excludeTags, failFast, parallelFlows, heal or paused.');
export type UpdateScheduleBody = z.infer<typeof UpdateScheduleBody>;

/** What a schedule runs, as stored in `schedules.selection`. */
interface ScheduleSelection {
  paths?: string[];
  tags: string[];
  excludeTags: string[];
  failFast: boolean;
  /** Missing in schedules stored before ADR 0036: one after another. */
  parallelFlows?: number;
  /** The run option heal (ADR 0048); missing means each environment's web.heal. */
  heal?: HealMode;
}

export interface ScheduleView {
  id: string;
  name: string;
  project: { id: string; slug: string };
  cron: string;
  timezone: string;
  environment: string | null;
  selection: { paths: string[]; tags: string[]; excludeTags: string[]; failFast: boolean; parallelFlows: number; heal: HealMode | null };
  paused: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** The next times it will fire, from Temporal; null when Temporal cannot be asked. */
  nextRuns: string[] | null;
  /** The newest run it started. */
  lastRun: { id: string; status: Run['status']; queuedAt: string } | null;
}

const NEEDS_TEMPORAL =
  'Schedules need runs to go through Temporal. Set CW_RUN_EXECUTOR=temporal on the API (with CW_TEMPORAL_ADDRESS), run the orchestrator, and restart the API.';

function temporalUnavailable(e: unknown): ApiError {
  const reason = e instanceof Error ? e.message : String(e);
  return new ApiError(503, 'temporal_unavailable', `Temporal did not accept the change, so nothing was saved: ${reason}. Check that Temporal is running and try again.`);
}

/** The Temporal schedule for a row: when it fires, scheduledRun starts a run from the row (ADR 0019). */
function temporalSchedule(row: Schedule, slug: string): ScheduleUpdateOptions<ScheduleOptionsStartWorkflowAction<Workflow>> {
  const input: ScheduledRunInput = { scheduleId: row.id };
  return {
    spec: { cronExpressions: [row.cron], timezone: row.timezone },
    action: {
      type: 'startWorkflow',
      workflowType: WORKFLOWS.scheduledRun,
      taskQueue: QUEUES.flows,
      workflowId: `schedule-${row.id}`,
      args: [input],
    },
    // A firing while the last run is still going is skipped; after an outage, only firings missed in the last
    // 10 minutes are made up.
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '10 minutes' },
    state: { paused: row.paused, note: `Chainwright schedule "${row.name}" in project "${slug}"` },
  };
}

/** Schedules of a project (build plan slice 2.8). */
@Controller('projects/:projectId/schedules')
export class SchedulesController {
  private readonly logger = new Logger('Schedules');

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Optional() @Inject(TEMPORAL_CLIENT) private readonly temporal?: Client,
  ) {}

  @Post()
  @RequireAction('schedules.write')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Body(new ZodPipe(CreateScheduleBody)) body: CreateScheduleBody,
  ): Promise<ScheduleView> {
    const project = await findProject(this.db, ref, principal);
    const temporal = this.requireTemporal();
    const selection: ScheduleSelection = {
      ...(body.paths !== undefined ? { paths: body.paths } : {}),
      tags: body.tags ?? [],
      excludeTags: body.excludeTags ?? [],
      failFast: body.failFast ?? false,
      parallelFlows: body.parallelFlows ?? 1,
      ...(body.heal !== undefined ? { heal: body.heal } : {}),
    };
    await this.check(project, body.environment ?? null, selection);

    const row = await this.db
      .transaction()
      .execute(async (trx) => {
        const created = await trx
          .insertInto('schedules')
          .values({
            project_id: project.id,
            name: body.name,
            cron: body.cron,
            timezone: body.timezone ?? 'UTC',
            environment_name: body.environment ?? null,
            selection: JSON.stringify(selection),
            paused: body.paused ?? false,
            created_by: principal.actor,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await writeAudit(trx, principal, {
          action: 'schedule.create',
          targetType: 'schedule',
          targetId: created.id,
          details: { project: project.slug, name: created.name, cron: created.cron, timezone: created.timezone },
        });
        // Last, so a refusal from Temporal rolls the row back.
        try {
          await temporal.schedule.create({ scheduleId: created.id, ...temporalSchedule(created, project.slug) });
        } catch (e) {
          throw temporalUnavailable(e);
        }
        return created;
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e, 'schedules_project_name')) {
          throw new ApiError(
            409,
            'schedule_exists',
            `Project "${project.slug}" already has a schedule named "${body.name}". Pick another name, or change it with PATCH /v1/projects/${project.slug}/schedules/${body.name}.`,
          );
        }
        throw e;
      });
    return await this.view(row, project);
  }

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<{ schedules: ScheduleView[] }> {
    const project = await findProject(this.db, ref, principal);
    const rows = await this.db.selectFrom('schedules').selectAll().where('project_id', '=', project.id).orderBy('name').execute();
    return { schedules: await Promise.all(rows.map((r) => this.view(r, project))) };
  }

  @Get(':scheduleId')
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('scheduleId') id: string): Promise<ScheduleView> {
    const project = await findProject(this.db, ref, principal);
    return await this.view(await this.find(project, id), project);
  }

  @Patch(':scheduleId')
  @RequireAction('schedules.write')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('scheduleId') id: string,
    @Body(new ZodPipe(UpdateScheduleBody)) body: UpdateScheduleBody,
  ): Promise<ScheduleView> {
    const project = await findProject(this.db, ref, principal);
    const current = await this.find(project, id);
    const temporal = this.requireTemporal();
    const was = current.selection as unknown as ScheduleSelection;
    const selection: ScheduleSelection = {
      ...(body.paths === null ? {} : body.paths !== undefined ? { paths: body.paths } : was.paths !== undefined ? { paths: was.paths } : {}),
      tags: body.tags ?? was.tags,
      excludeTags: body.excludeTags ?? was.excludeTags,
      failFast: body.failFast ?? was.failFast,
      parallelFlows: body.parallelFlows ?? was.parallelFlows ?? 1,
      ...(body.heal === null ? {} : body.heal !== undefined ? { heal: body.heal } : was.heal !== undefined ? { heal: was.heal } : {}),
    };
    const environment = body.environment === undefined ? current.environment_name : body.environment;
    await this.check(project, environment, selection);

    const row = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('schedules')
        .set({
          cron: body.cron ?? current.cron,
          timezone: body.timezone ?? current.timezone,
          environment_name: environment,
          selection: JSON.stringify(selection),
          paused: body.paused ?? current.paused,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', current.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, { action: 'schedule.update', targetType: 'schedule', targetId: current.id, details: { changes: body } });
      try {
        await temporal.schedule.getHandle(current.id).update(() => temporalSchedule(updated, project.slug));
      } catch (e) {
        if (e instanceof ScheduleNotFoundError) {
          // Lost on the Temporal side (for example a new Temporal database): create it again.
          try {
            await temporal.schedule.create({ scheduleId: updated.id, ...temporalSchedule(updated, project.slug) });
            return updated;
          } catch (again) {
            throw temporalUnavailable(again);
          }
        }
        throw temporalUnavailable(e);
      }
      return updated;
    });
    return await this.view(row, project);
  }

  @Delete(':scheduleId')
  @RequireAction('schedules.write')
  @HttpCode(204)
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('scheduleId') id: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const current = await this.find(project, id);
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('schedules').where('id', '=', current.id).execute();
      await writeAudit(trx, principal, {
        action: 'schedule.delete',
        targetType: 'schedule',
        targetId: current.id,
        details: { project: project.slug, name: current.name },
      });
      if (this.temporal) await deleteTemporalSchedule(this.temporal, current.id).catch((e: unknown) => {
        throw temporalUnavailable(e);
      });
    });
  }

  /** Starts a run now, even when the schedule is paused or its last run is still going. */
  @Post(':scheduleId/trigger')
  @RequireAction('schedules.trigger')
  @HttpCode(202)
  async trigger(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('scheduleId') id: string): Promise<ScheduleView> {
    const project = await findProject(this.db, ref, principal);
    const current = await this.find(project, id);
    const temporal = this.requireTemporal();
    try {
      await temporal.schedule.getHandle(current.id).trigger(ScheduleOverlapPolicy.ALLOW_ALL);
    } catch (e) {
      if (e instanceof ScheduleNotFoundError) {
        throw new ApiError(
          409,
          'schedule_not_in_temporal',
          `Schedule "${current.name}" is missing in Temporal. Save it again with PATCH /v1/projects/${project.slug}/schedules/${current.name} (any field) to restore it.`,
        );
      }
      throw temporalUnavailable(e);
    }
    await writeAudit(this.db, principal, { action: 'schedule.trigger', targetType: 'schedule', targetId: current.id, details: { name: current.name } });
    return await this.view(current, project);
  }

  private requireTemporal(): Client {
    if (!this.temporal) throw new ApiError(409, 'schedules_need_temporal', NEEDS_TEMPORAL);
    return this.temporal;
  }

  /** Refuses a schedule that could not run now: an unknown environment, or a selection that matches nothing. */
  private async check(project: Project, environment: string | null, selection: ScheduleSelection): Promise<void> {
    if (environment !== null) await findEnvironment(this.db, project.id, project.slug, environment);
    const { folder, root } = await projectFlows(this.config, project);
    await prepareRun(selection, folder, root, project.slug);
  }

  private async find(project: Project, ref: string): Promise<Schedule> {
    const row = await this.db
      .selectFrom('schedules')
      .selectAll()
      .where('project_id', '=', project.id)
      .where((eb) => (UUID.test(ref) ? eb.or([eb('id', '=', ref), eb('name', '=', ref)]) : eb('name', '=', ref)))
      .executeTakeFirst();
    if (!row) {
      throw new ApiError(
        404,
        'schedule_not_found',
        `Project "${project.slug}" has no schedule "${ref}". See its schedules with GET /v1/projects/${project.slug}/schedules.`,
      );
    }
    return row;
  }

  private async view(row: Schedule, project: Project): Promise<ScheduleView> {
    const selection = row.selection as unknown as ScheduleSelection;
    const last = await this.db
      .selectFrom('runs')
      .select(['id', 'status', 'queued_at'])
      .where('schedule_id', '=', row.id)
      .orderBy('queued_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    let nextRuns: string[] | null = null;
    if (this.temporal) {
      try {
        const described = await this.temporal.schedule.getHandle(row.id).describe();
        nextRuns = described.info.nextActionTimes.map((d) => d.toISOString());
      } catch (e) {
        if (!(e instanceof ScheduleNotFoundError)) this.logger.warn(`Could not read schedule ${row.id} from Temporal: ${String(e)}`);
      }
    }
    return {
      id: row.id,
      name: row.name,
      project: { id: project.id, slug: project.slug },
      cron: row.cron,
      timezone: row.timezone,
      environment: row.environment_name,
      selection: { paths: selection.paths ?? ['.'], tags: selection.tags, excludeTags: selection.excludeTags, failFast: selection.failFast, parallelFlows: selection.parallelFlows ?? 1, heal: selection.heal ?? null },
      paused: row.paused,
      createdBy: row.created_by,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      nextRuns,
      lastRun: last ? { id: last.id, status: last.status, queuedAt: last.queued_at.toISOString() } : null,
    };
  }
}

/** Deletes a Temporal schedule; one that is already gone is fine. */
export async function deleteTemporalSchedule(temporal: Client, id: string): Promise<void> {
  try {
    await temporal.schedule.getHandle(id).delete();
  } catch (e) {
    if (!(e instanceof ScheduleNotFoundError)) throw e;
  }
}
