import type { Migration, MigrationProvider } from 'kysely/migration';
import * as m0001 from './0001_initial.js';
import * as m0002 from './0002_api_tokens.js';

/**
 * Every migration, in order. Listed here instead of read from a folder, so the compiled app needs no
 * file-system scanning and works the same on every platform. Add new migrations at the end.
 */
export const MIGRATIONS: Record<string, Migration> = {
  '0001_initial': m0001,
  '0002_api_tokens': m0002,
};

export const migrationProvider: MigrationProvider = {
  getMigrations: async () => MIGRATIONS,
};
