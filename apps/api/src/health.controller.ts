import { Controller, Get } from '@nestjs/common';

export interface HealthBody {
  status: 'ok';
  service: 'chainwright-api';
}

/** Liveness check. Database reachability is added with the database module (build plan slice 1.3). */
@Controller('health')
export class HealthController {
  @Get()
  health(): HealthBody {
    return { status: 'ok', service: 'chainwright-api' };
  }
}
