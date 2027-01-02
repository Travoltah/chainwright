import { S3ArtifactStore, secretProviderFrom, type ArtifactStore } from '@chainwright/runs';
import 'reflect-metadata';
import {
  Inject,
  Injectable,
  Module,
  RequestMethod,
  type DynamicModule,
  type LoggerService,
  type LogLevel,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ApiConfig } from './config.js';
import type { Db } from './db/database.js';
import { AuthGuard } from './auth/auth.guard.js';
import { MeController } from './auth/me.controller.js';
import { GroupRolesController, GroupsController } from './auth/group-roles.controller.js';
import { AuditController } from './audit-log/audit.controller.js';
import { PeopleController } from './auth/people.controller.js';
import { ScimGroupsController } from './scim/groups.controller.js';
import { ScimController } from './scim/scim.controller.js';
import { TokensController } from './auth/tokens.controller.js';
import { DataSetsController } from './data-sets/data-sets.controller.js';
import { HealProposalsController } from './heal/proposals.controller.js';
import { ScreenshotReviewsController } from './heal/screenshots.controller.js';
import { RecordingsController } from './projects/recordings.controller.js';
import { EnvironmentsController } from './environments/environments.controller.js';
import { ErrorFilter } from './errors.js';
import { HealthController } from './health.controller.js';
import { API_CONFIG, DATABASE } from './injection.js';
import { OpenApiController } from './openapi/openapi.controller.js';
import { FlowsController } from './projects/flows.controller.js';
import { ProjectsController } from './projects/projects.controller.js';
import { TemplatesController } from './projects/templates.controller.js';
import { ConnectorOutbox } from './connectors.js';
import { AzureReposWebhookController, BitbucketWebhookController, GitHubWebhookController, GitLabWebhookController, PullRequestChecks, RepositoryChecksController } from './projects/checks.js';
import { DefectReporter, JiraController } from './projects/jira.js';
import { NotificationsController, RunNotifier } from './projects/notifications.js';
import { TestRailController, TestRailReporter } from './projects/testrail.js';
import { XrayController, XrayReporter } from './projects/xray.js';
import { ZephyrController, ZephyrReporter } from './projects/zephyr.js';
import { RunTriager } from './runs/triage.js';
import { RunCopier } from './trends/copy.js';
import { RepositoryController, RepositorySync } from './projects/repository.js';
import { RunEventHub } from './runs/events.js';
import type { SecretProvider } from '@chainwright/engine';
import type { Client } from '@temporalio/client';
import { ARTIFACT_STORE, InProcessRunExecutor, noSecretProvider, RUN_EXECUTOR, SECRET_PROVIDER } from './runs/executor.js';
import { TEMPORAL_CLIENT, TemporalRunExecutor } from './runs/temporal-executor.js';
import { RunWatcher } from './runs/watcher.js';
import { DashboardController } from './runs/dashboard.js';
import { TrendsController } from './trends/trends.js';
import { ProjectRunsController, RunsController } from './runs/runs.controller.js';
import { SchedulesController } from './schedules/schedules.controller.js';

export { ApiError, type ErrorBody } from './errors.js';
export { ConfigError, loadConfig, type ApiConfig } from './config.js';
export { createDatabase, migrateToLatest, waitForDatabase, DatabaseStartupError, type Db } from './db/database.js';
export { API_CONFIG, DATABASE } from './injection.js';
export type { Principal } from './auth/principal.js';
export { markInterruptedRuns, noSecretProvider } from './runs/executor.js';

const CLOSE_DATABASE = Symbol('CLOSE_DATABASE');

/** Closes the connection pool after Nest stops taking requests, when the app owns the pool. */
@Injectable()
class DatabaseLifecycle implements OnApplicationShutdown {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOSE_DATABASE) private readonly close: boolean,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.close) await this.db.destroy();
  }
}

/** Every controller the app serves; openapi.test.ts checks each route is in the OpenAPI document. */
export const CONTROLLERS = [
  HealthController,
  MeController,
  TokensController,
  PeopleController,
  GroupsController,
  GroupRolesController,
  AuditController,
  ScimController,
  ScimGroupsController,
  ProjectsController,
  RepositoryController,
  RepositoryChecksController,
  GitHubWebhookController,
  GitLabWebhookController,
  BitbucketWebhookController,
  AzureReposWebhookController,
  JiraController,
  NotificationsController,
  TestRailController,
  ZephyrController,
  XrayController,
  EnvironmentsController,
  DataSetsController,
  HealProposalsController,
  ScreenshotReviewsController,
  RecordingsController,
  FlowsController,
  TemplatesController,
  ProjectRunsController,
  DashboardController,
  TrendsController,
  RunsController,
  SchedulesController,
  OpenApiController,
];

@Module({ controllers: CONTROLLERS })
class AppModule {
  static with(
    config: ApiConfig,
    db: Db,
    closeDatabase: boolean,
    secrets: SecretProvider,
    temporal: Client | undefined,
    artifacts: ArtifactStore | null,
  ): DynamicModule {
    return {
      module: AppModule,
      providers: [
        { provide: API_CONFIG, useValue: config },
        { provide: DATABASE, useValue: db },
        { provide: CLOSE_DATABASE, useValue: closeDatabase },
        DatabaseLifecycle,
        { provide: SECRET_PROVIDER, useValue: secrets },
        { provide: ARTIFACT_STORE, useValue: artifacts },
        RunEventHub,
        RunWatcher,
        RepositorySync,
        ConnectorOutbox,
        PullRequestChecks,
        DefectReporter,
        RunNotifier,
        TestRailReporter,
        ZephyrReporter,
        XrayReporter,
        RunTriager,
        RunCopier,
        ...(temporal !== undefined
          ? [{ provide: TEMPORAL_CLIENT, useValue: temporal }, TemporalRunExecutor, { provide: RUN_EXECUTOR, useExisting: TemporalRunExecutor }]
          : [InProcessRunExecutor, { provide: RUN_EXECUTOR, useExisting: InProcessRunExecutor }]),
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
      exports: [API_CONFIG, DATABASE],
    };
  }
}

/** The provider CW_SECRETS_PROVIDER (or CW_SECRETS_DIR) picks, or one that explains how to set one up. */
export function secretProviderFor(config: ApiConfig): SecretProvider {
  return config.secrets !== undefined ? secretProviderFrom(config.secrets) : noSecretProvider;
}

export interface CreateAppOptions {
  /** The database handle. The caller creates it and runs migrations before creating the app. */
  db: Db;
  /** Destroy the pool when the app closes. Tests that share one pool across apps leave this off. */
  closeDatabaseOnShutdown?: boolean;
  /** Where runs get secret values. Default: the CW_SECRETS_DIR folder, or none when it is not set. */
  secretProvider?: SecretProvider;
  /** The Temporal client; required when config.runExecutor is `temporal`. */
  temporalClient?: Client;
  /** Where evidence files go. Default: an S3 store from config.artifacts, or none. */
  artifactStore?: ArtifactStore;
  /** Nest logger setting; tests pass `false`. */
  logger?: LoggerService | LogLevel[] | false;
}

/** Builds the API application without listening, so tests can start it on any port. */
export async function createApp(config: ApiConfig, options: CreateAppOptions): Promise<NestExpressApplication> {
  if (config.runExecutor === 'temporal' && options.temporalClient === undefined) {
    throw new Error('CW_RUN_EXECUTOR is temporal, but no Temporal client was given to createApp.');
  }
  const temporal = config.runExecutor === 'temporal' ? options.temporalClient : undefined;
  const artifacts = options.artifactStore ?? (config.artifacts ? new S3ArtifactStore(config.artifacts) : null);
  const module = AppModule.with(config, options.db, options.closeDatabaseOnShutdown ?? false, options.secretProvider ?? secretProviderFor(config), temporal, artifacts);
  const app = await NestFactory.create<NestExpressApplication>(module, {
    logger: options.logger ?? ['log', 'warn', 'error'],
    bodyParser: false,
    // GitHub signs the exact bytes of a webhook, so the JSON parser keeps them (req.rawBody).
    rawBody: true,
  });
  // 2 MB: a data set may hold 1 MB of rows, and its CSV or YAML text arrives inside a JSON body (ADR 0047).
  // SCIM clients send application/scim+json (ADR 0068).
  app.useBodyParser('json', { limit: '2mb', type: ['application/json', 'application/scim+json'] });
  app.setGlobalPrefix('v1', {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'openapi.json', method: RequestMethod.GET },
    ],
  });
  app.useGlobalFilters(new ErrorFilter());
  app.disable('x-powered-by');
  app.enableShutdownHooks();
  return app;
}
