import type { ColumnType, Generated, Insertable, JSONColumnType, Selectable, Updateable } from 'kysely';

/** Timestamps are written as Date or ISO text and read back as Date. */
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;

export const RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'incomplete', 'cancelled', 'error'] as const;
export type RunStatusValue = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = ['passed', 'failed', 'error', 'skipped', 'not_compiled'] as const;
export type StepStatusValue = (typeof STEP_STATUSES)[number];

export const PHASES = ['setup', 'steps', 'teardown'] as const;

export interface ProjectsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  flows_path: string;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface EnvironmentsTable {
  id: Generated<string>;
  project_id: string;
  name: string;
  /** The env, data, databases and web sections of an environment file. Never secret values. */
  config: JSONColumnType<Record<string, unknown>>;
  secret_names: ColumnType<string[], string[] | undefined, string[]>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface RunsTable {
  id: Generated<string>;
  project_id: string;
  environment_id: string | null;
  /** Kept so history still says which environment ran after the environment is deleted. */
  environment_name: string | null;
  status: ColumnType<RunStatusValue, RunStatusValue | undefined, RunStatusValue>;
  selection: JSONColumnType<Record<string, unknown>>;
  trigger: string;
  created_by: string;
  queued_at: CreatedAt;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
  summary: JSONColumnType<Record<string, unknown>> | null;
}

export interface RunStepsTable {
  id: Generated<string>;
  run_id: string;
  /** Order of the step within the run (across flows and rows). */
  position: number;
  flow_id: string;
  flow_file: string | null;
  row_label: string | null;
  phase: (typeof PHASES)[number];
  step_id: string;
  label: string | null;
  channel: string;
  status: StepStatusValue;
  attempts: number;
  started_at: Timestamp | null;
  duration_ms: number;
  message: string | null;
  /** Assertions and extracted values, masked before writing. */
  outputs: JSONColumnType<Record<string, unknown>>;
  /** Evidence references, masked before writing. */
  evidence: JSONColumnType<unknown[]>;
}

export interface AuditLogTable {
  id: Generated<string>;
  at: CreatedAt;
  actor: string;
  action: string;
  target_type: string;
  target_id: string | null;
  details: JSONColumnType<Record<string, unknown>>;
}

/** Every table the API owns. */
export interface Database {
  projects: ProjectsTable;
  environments: EnvironmentsTable;
  runs: RunsTable;
  run_steps: RunStepsTable;
  audit_log: AuditLogTable;
}

export type Project = Selectable<ProjectsTable>;
export type NewProject = Insertable<ProjectsTable>;
export type ProjectUpdate = Updateable<ProjectsTable>;
export type Environment = Selectable<EnvironmentsTable>;
export type Run = Selectable<RunsTable>;
export type RunStep = Selectable<RunStepsTable>;
export type AuditEntry = Selectable<AuditLogTable>;
