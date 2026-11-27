import { Catch, HttpException, HttpStatus, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RunSelectionError } from '@chainwright/runs';

/** The body of every error response (ADR 0016). */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

/** An error with a stable code and a plain message that says what went wrong and how to fix it. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}

/** Turns every thrown error into the standard error shape. Unexpected errors are logged, never echoed. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('ErrorFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const [status, payload] = describe(exception, req);
    if (status >= 500) {
      this.logger.error(
        `${req.method} ${req.originalUrl} failed`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }
    res.status(status).json(payload);
  }
}

function describe(exception: unknown, req: Request): [number, ErrorBody] {
  if (exception instanceof ApiError) {
    return [exception.status, errorBody(exception.code, exception.message, exception.details)];
  }
  // A run selection that cannot run, from the shared run preparation (@chainwright/runs).
  if (exception instanceof RunSelectionError) {
    return [exception.status, errorBody(exception.code, exception.message)];
  }
  // Express middleware errors (body parser, path decoding) arrive wrapped by Nest with the original as `cause`.
  const original = exception instanceof HttpException ? exception.cause : exception;
  const type = (original as { type?: unknown } | undefined)?.type;
  if (type === 'entity.parse.failed') {
    return [400, errorBody('invalid_json', 'The request body is not valid JSON. Check for missing quotes, commas or brackets.')];
  }
  if (type === 'entity.too.large') {
    return [413, errorBody('body_too_large', 'The request body is larger than 1 MB. Send less data in one request.')];
  }
  if (original instanceof URIError) {
    return [400, errorBody('invalid_path', 'The request path has invalid percent-encoding (for example a lone "%"). Encode special characters in the path.')];
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    if (status === HttpStatus.NOT_FOUND) {
      const path = req.originalUrl.split('?')[0] ?? req.originalUrl;
      return [
        status,
        errorBody(
          'not_found',
          `No endpoint matches ${req.method} ${path}. Check the method and path; endpoints are listed in docs/architecture/control-plane.md.`,
        ),
      ];
    }
    return [status, errorBody(codeFor(status), exception.message)];
  }
  return [
    HttpStatus.INTERNAL_SERVER_ERROR,
    errorBody('internal_error', 'Something went wrong on the server. It has been logged; try again, and report it if it keeps happening.'),
  ];
}

function codeFor(status: number): string {
  const name = HttpStatus[status];
  return typeof name === 'string' ? name.toLowerCase() : `http_${status}`;
}
