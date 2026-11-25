import 'reflect-metadata';
import { Module, RequestMethod, type DynamicModule, type LoggerService, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ApiConfig } from './config.js';
import { ErrorFilter } from './errors.js';
import { HealthController } from './health.controller.js';

export { ApiError, type ErrorBody } from './errors.js';
export { ConfigError, loadConfig, type ApiConfig } from './config.js';

/** Injection token for the loaded {@link ApiConfig}. */
export const API_CONFIG = Symbol('API_CONFIG');

@Module({ controllers: [HealthController] })
class AppModule {
  static with(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      providers: [{ provide: API_CONFIG, useValue: config }],
      exports: [API_CONFIG],
    };
  }
}

export interface CreateAppOptions {
  /** Nest logger setting; tests pass `false`. */
  logger?: LoggerService | LogLevel[] | false;
}

/** Builds the API application without listening, so tests can start it on any port. */
export async function createApp(config: ApiConfig, options: CreateAppOptions = {}): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.with(config), {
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
