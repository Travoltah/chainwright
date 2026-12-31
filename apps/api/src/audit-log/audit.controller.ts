import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { parseCheckpoint, verifyChain, type ChainReport } from './chain.js';

export const VerifyAuditQuery = z.strictObject({
  checkpoint: z
    .string()
    .optional()
    .describe('An entry id and hash you recorded earlier, as `<id>:<hash>` (a report\'s head): the check then also fails if that entry is gone or different'),
});
export type VerifyAuditQuery = z.infer<typeof VerifyAuditQuery>;

export const ExportAuditQuery = z.strictObject({
  format: z.enum(['jsonl', 'csv']).default('jsonl').describe('JSON Lines (one entry per line) or CSV'),
  from: z.iso.datetime({ offset: true }).optional().describe('Only entries written at or after this time'),
  to: z.iso.datetime({ offset: true }).optional().describe('Only entries written before this time'),
});
export type ExportAuditQuery = z.infer<typeof ExportAuditQuery>;

const PAGE = 2000;
const COLUMNS = ['id', 'at', 'actor', 'action', 'targetType', 'targetId', 'details', 'prevHash', 'hash'] as const;

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The audit log covers every project, so only callers with no project limit read it. */
function allProjects(principal: Principal): void {
  if (principal.projectId !== null) {
    throw new ApiError(403, 'forbidden', 'The audit log covers every project, and this token is limited to one. Use an Admin token for all projects, or sign in as an Admin.');
  }
}

/** /v1/audit (build plan 23.4, ADR 0071): check the audit log's hash chain, and export it. */
@Controller('audit')
export class AuditController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get('verify')
  @RequireAction('audit.read')
  async verify(@CurrentPrincipal() principal: Principal, @Query(new ZodPipe(VerifyAuditQuery, 'query string')) query: VerifyAuditQuery): Promise<ChainReport> {
    allProjects(principal);
    let checkpoint: { id: string; hash: string } | undefined;
    if (query.checkpoint !== undefined) {
      checkpoint = parseCheckpoint(query.checkpoint);
      if (!checkpoint) throw new ApiError(400, 'invalid_request', `checkpoint is "${query.checkpoint}"; give it as <id>:<hash>, from the head of an earlier check, for example 1042:9f86d0...`);
    }
    return verifyChain(this.db, checkpoint);
  }

  @Get('export')
  @RequireAction('audit.read')
  async export(@CurrentPrincipal() principal: Principal, @Query(new ZodPipe(ExportAuditQuery, 'query string')) query: ExportAuditQuery, @Res() res: Response): Promise<void> {
    allProjects(principal);
    const csv = query.format === 'csv';
    const stamp = new Date().toISOString().slice(0, 10);
    res.status(200);
    res.setHeader('Content-Type', csv ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="chainwright-audit-${stamp}.${query.format}"`);
    if (csv) res.write(`${COLUMNS.join(',')}\n`);
    let after = '0';
    for (;;) {
      let q = this.db
        .selectFrom('audit_log')
        .selectAll()
        .select(sql<string>`to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('at_text'))
        .where('id', '>', after);
      if (query.from) q = q.where('at', '>=', new Date(query.from));
      if (query.to) q = q.where('at', '<', new Date(query.to));
      const rows = await q.orderBy('id').limit(PAGE).execute();
      for (const r of rows) {
        const entry = { id: r.id, at: r.at_text, actor: r.actor, action: r.action, targetType: r.target_type, targetId: r.target_id, details: r.details, prevHash: r.prev_hash, hash: r.hash };
        const line = csv ? COLUMNS.map((c) => csvCell(entry[c])).join(',') : JSON.stringify(entry);
        if (!res.write(`${line}\n`)) await new Promise((resolve) => res.once('drain', resolve));
      }
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1]?.id ?? after;
    }
    res.end();
  }
}
