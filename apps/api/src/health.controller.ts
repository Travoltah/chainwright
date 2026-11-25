import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { ApiConfig } from './config.js';
import { Public } from './auth/principal.js';
import { describeDatabase, isDatabaseReachable, type Db } from './db/database.js';
import { API_CONFIG, DATABASE } from './injection.js';

export type HealthBody =
  | { status: 'ok'; service: 'chainwright-api'; database: 'ok' }
  | { status: 'unavailable'; service: 'chainwright-api'; database: 'unreachable'; message: string };

/** Liveness and database reachability. Answers 503 when the database cannot be reached. */
@Controller('health')
@Public()
export class HealthController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  @Get()
  async health(@Res({ passthrough: true }) res: Response): Promise<HealthBody> {
    if (await isDatabaseReachable(this.db)) {
      return { status: 'ok', service: 'chainwright-api', database: 'ok' };
    }
    res.status(503);
    return {
      status: 'unavailable',
      service: 'chainwright-api',
      database: 'unreachable',
      message: `The API cannot reach its database at ${describeDatabase(this.config.db)}. Check that Postgres is running and the CW_DB_* settings are right.`,
    };
  }
}
