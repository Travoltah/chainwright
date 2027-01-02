import type { Migration, MigrationProvider } from 'kysely/migration';
import * as m0001 from './0001_initial.js';
import * as m0002 from './0002_api_tokens.js';
import * as m0003 from './0003_run_results.js';
import * as m0004 from './0004_orchestration.js';
import * as m0005 from './0005_schedules.js';
import * as m0006 from './0006_connector_outbox.js';
import * as m0007 from './0007_project_repositories.js';
import * as m0008 from './0008_flow_drafts.js';
import * as m0009 from './0009_pull_request_checks.js';
import * as m0010 from './0010_jira_defects.js';
import * as m0011 from './0011_run_recordings.js';
import * as m0012 from './0012_data_sets.js';
import * as m0013 from './0013_pool_leases.js';
import * as m0014 from './0014_run_flow_pools.js';
import * as m0015 from './0015_element_fingerprints.js';
import * as m0016 from './0016_heal_proposals.js';
import * as m0017 from './0017_run_triage.js';
import * as m0018 from './0018_notifications.js';
import * as m0019 from './0019_testrail.js';
import * as m0020 from './0020_zephyr.js';
import * as m0021 from './0021_xray.js';
import * as m0022 from './0022_screenshots.js';
import * as m0023 from './0023_run_trends.js';
import * as m0024 from './0024_project_roles.js';
import * as m0025 from './0025_people.js';
import * as m0026 from './0026_groups.js';
import * as m0027 from './0027_audit_chain.js';
import * as m0028 from './0028_gitlab_repositories.js';
import * as m0029 from './0029_bitbucket_repositories.js';
import * as m0030 from './0030_azure_repos_repositories.js';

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
  '0006_connector_outbox': m0006,
  '0007_project_repositories': m0007,
  '0008_flow_drafts': m0008,
  '0009_pull_request_checks': m0009,
  '0010_jira_defects': m0010,
  '0011_run_recordings': m0011,
  '0012_data_sets': m0012,
  '0013_pool_leases': m0013,
  '0014_run_flow_pools': m0014,
  '0015_element_fingerprints': m0015,
  '0016_heal_proposals': m0016,
  '0017_run_triage': m0017,
  '0018_notifications': m0018,
  '0019_testrail': m0019,
  '0020_zephyr': m0020,
  '0021_xray': m0021,
  '0022_screenshots': m0022,
  '0023_run_trends': m0023,
  '0024_project_roles': m0024,
  '0025_people': m0025,
  '0026_groups': m0026,
  '0027_audit_chain': m0027,
  '0028_gitlab_repositories': m0028,
  '0029_bitbucket_repositories': m0029,
  '0030_azure_repos_repositories': m0030,
};

export const migrationProvider: MigrationProvider = {
  getMigrations: async () => MIGRATIONS,
};
