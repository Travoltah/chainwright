import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from './errors.js';

export interface FieldIssue {
  /** Dotted path to the field, for example `role` or `env.baseUrl`; empty for the whole body. */
  field: string;
  message: string;
}

/** Validates a request body or query with zod and answers 400 with every problem listed. */
export class ZodPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(
    private readonly schema: T,
    private readonly what = 'request body',
  ) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    const issues: FieldIssue[] = result.error.issues.map((issue) => ({
      field: issue.path.map(String).join('.'),
      message: issue.message,
    }));
    const summary = issues.map((i) => (i.field ? `${i.field}: ${i.message}` : i.message)).join('; ');
    throw new ApiError(400, 'invalid_request', `The ${this.what} is not valid. ${summary}.`, { issues });
  }
}
