import { createRequire } from 'node:module';
import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/principal.js';
import { buildOpenApiDocument } from './document.js';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

/** GET /openapi.json (build plan slice 1.10). Built once, on the first request. */
@Controller('openapi.json')
@Public()
export class OpenApiController {
  private document: Record<string, unknown> | undefined;

  @Get()
  get(): Record<string, unknown> {
    this.document ??= buildOpenApiDocument(version);
    return this.document;
  }
}
