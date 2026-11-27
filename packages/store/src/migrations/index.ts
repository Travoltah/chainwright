import type { Migration, MigrationProvider } from 'kysely/migration';
import * as m0001 from './0001_initial.js';
import * as m0002 from './0002_api_tokens.js';
import * as m0003 from './0003_run_results.js';
import * as m0004 from './0004_orchestration.js';
import * as m0005 from './0005_schedules.js';

/**
 * Every migration, in order. Listed here instead of read from a folder, so the compiled app needs no
 * file-system scanning and works the same on every platform. Add new migrations at the end.
 */
export const MIGRATIONS: Record<string, Migration> = {
  '0001_initial': m0001,
  '0002_api_tokens': m0002,
  '0003_run_results': m0003,
  '0004_orchestration': m0004,
  '0005_schedules': m0005,
};

export const migrationProvider: MigrationProvider = {
  getMigrations: async () => MIGRATIONS,
};
