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
import { TokensController } from './auth/tokens.controller.js';
import { EnvironmentsController } from './environments/environments.controller.js';
import { ErrorFilter } from './errors.js';
import { HealthController } from './health.controller.js';
import { API_CONFIG, DATABASE } from './injection.js';
import { FlowsController } from './projects/flows.controller.js';
import { ProjectsController } from './projects/projects.controller.js';
import { RunEventHub } from './runs/events.js';
import { InProcessRunExecutor, noSecrets, RUN_EXECUTOR, SECRET_SOURCE, type SecretSource } from './runs/executor.js';
import { ProjectRunsController, RunsController } from './runs/runs.controller.js';

export { ApiError, type ErrorBody } from './errors.js';
export { ConfigError, loadConfig, type ApiConfig } from './config.js';
export { createDatabase, migrateToLatest, waitForDatabase, DatabaseStartupError, type Db } from './db/database.js';
export { API_CONFIG, DATABASE } from './injection.js';
export type { Principal } from './auth/principal.js';
export { markInterruptedRuns, type SecretSource } from './runs/executor.js';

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

@Module({ controllers: [HealthController, TokensController, ProjectsController, EnvironmentsController, FlowsController, ProjectRunsController, RunsController] })
class AppModule {
  static with(config: ApiConfig, db: Db, closeDatabase: boolean, secretSource: SecretSource): DynamicModule {
    return {
      module: AppModule,
      providers: [
        { provide: API_CONFIG, useValue: config },
        { provide: DATABASE, useValue: db },
        { provide: CLOSE_DATABASE, useValue: closeDatabase },
        DatabaseLifecycle,
        { provide: SECRET_SOURCE, useValue: secretSource },
        RunEventHub,
        InProcessRunExecutor,
        { provide: RUN_EXECUTOR, useExisting: InProcessRunExecutor },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
      exports: [API_CONFIG, DATABASE],
    };
  }
}

export interface CreateAppOptions {
  /** The database handle. The caller creates it and runs migrations before creating the app. */
  db: Db;
  /** Destroy the pool when the app closes. Tests that share one pool across apps leave this off. */
  closeDatabaseOnShutdown?: boolean;
  /** Where runs get secret values. Default: none (slice 1.9 adds the secrets folder). */
  secretSource?: SecretSource;
  /** Nest logger setting; tests pass `false`. */
  logger?: LoggerService | LogLevel[] | false;
}

/** Builds the API application without listening, so tests can start it on any port. */
export async function createApp(config: ApiConfig, options: CreateAppOptions): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.with(config, options.db, options.closeDatabaseOnShutdown ?? false, options.secretSource ?? noSecrets), {
    logger: options.logger ?? ['log', 'warn', 'error'],
    bodyParser: false,
  });
  app.useBodyParser('json', { limit: '1mb' });
  app.setGlobalPrefix('v1', { exclude: [{ path: 'health', method: RequestMethod.GET }] });
  app.useGlobalFilters(new ErrorFilter());
  app.disable('x-powered-by');
  app.enableShutdownHooks();
  return app;
}
