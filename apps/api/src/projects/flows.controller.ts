import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { projectFolder } from '@chainwright/runs';
import { findFlowFiles, listingOf, loadFlowFile, type FlowListing } from '@chainwright/engine';
import { matchesTags, parseTagFilter } from '@chainwright/flow-schema';
import { z } from 'zod';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { readFlowSource, type FlowSource } from './flow-file.js';
import { findProject } from './lookup.js';

const TagList = z.union([z.string(), z.array(z.string())]).optional();
export const FlowsQuery = z.strictObject({ tags: TagList, excludeTags: TagList });
type FlowsQuery = z.infer<typeof FlowsQuery>;
export const FlowSourceQuery = z.strictObject({ file: z.string().min(1, 'give the flow file, for example payments/cash-out.flow.yaml') });
type FlowSourceQuery = z.infer<typeof FlowSourceQuery>;

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export { projectFolder } from '@chainwright/runs';

/** GET /v1/projects/:projectId/flows (build plan slice 1.6): the same entries as `cw list --json`. */
@Controller('projects/:projectId/flows')
export class FlowsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(FlowsQuery, 'query string')) query: FlowsQuery,
  ): Promise<{ flows: FlowListing[] }> {
    const project = await findProject(this.db, ref, principal);
    const folder = await projectFolder(this.config.flowsRoot, project);
    const filter = parseTagFilter(asList(query.tags), asList(query.excludeTags));
    const files = await findFlowFiles([folder], folder);
    const loaded = await Promise.all(files.map((f) => loadFlowFile(f, folder, { root: this.config.flowsRoot })));
    const matched = loaded.filter((l) => !l.flow || matchesTags(l.flow.tags, filter));
    return { flows: matched.map(listingOf) };
  }

  /** GET /v1/projects/:projectId/flows/source?file=... (build plan slice 4.3): one flow file for the flow view. */
  @Get('source')
  async source(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(FlowSourceQuery, 'query string')) query: FlowSourceQuery,
  ): Promise<FlowSource> {
    const project = await findProject(this.db, ref, principal);
    const folder = await projectFolder(this.config.flowsRoot, project);
    return readFlowSource(folder, this.config.flowsRoot, query.file);
  }
}
