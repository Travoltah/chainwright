import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { findFlowFiles, isInside, listingOf, loadFlowFile, type FlowListing } from '@chainwright/engine';
import { matchesTags, parseTagFilter } from '@chainwright/flow-schema';
import { z } from 'zod';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { Project } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { findProject } from './lookup.js';

const TagList = z.union([z.string(), z.array(z.string())]).optional();
export const FlowsQuery = z.strictObject({ tags: TagList, excludeTags: TagList });
type FlowsQuery = z.infer<typeof FlowsQuery>;

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/**
 * The project's flows folder: `flowsPath` inside CW_FLOWS_ROOT. Paths that leave the root, including through
 * symbolic links, are refused.
 */
export async function projectFolder(flowsRoot: string, project: Project): Promise<string> {
  const folder = resolve(flowsRoot, project.flows_path);
  if (!(await isInside(flowsRoot, folder))) {
    throw new ApiError(
      409,
      'flows_path_outside_root',
      `Project "${project.slug}" has flowsPath "${project.flows_path}", which leads outside the flows folder the API reads (CW_FLOWS_ROOT). ` +
        `Change it with PATCH /v1/projects/${project.slug}.`,
    );
  }
  const info = await stat(folder).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new ApiError(
      409,
      'flows_folder_not_found',
      `Project "${project.slug}" keeps its flows in "${project.flows_path}", but that folder does not exist inside CW_FLOWS_ROOT. ` +
        `Create the folder, mount it into the API, or change flowsPath with PATCH /v1/projects/${project.slug}.`,
    );
  }
  return folder;
}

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
}
