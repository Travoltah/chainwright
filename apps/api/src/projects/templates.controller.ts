/**
 * Process templates for a project (build plan 13.3, ADR 0050): Chainwright's own, and the project's in a templates/
 * folder of its flows folder, which hide Chainwright's of the same name. The studio lists them, asks for the values
 * and saves the made flow with PUT .../flows/source, so a linked project gets a pull request as with any other save.
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { join } from 'node:path';
import { BUILT_IN_TEMPLATES, findTemplates, loadTemplate, type LoadedTemplate } from '@chainwright/engine';
import { renderTemplate, type Issue, type TemplateParameter } from '@chainwright/flow-schema';
import { projectFlows } from '@chainwright/runs';
import { z } from 'zod';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { findProject } from './lookup.js';

/** The folder in a project's flows folder that holds its own templates. */
export const PROJECT_TEMPLATES = 'templates';

export interface TemplateEntry {
  name: string;
  title: string;
  description: string;
  parameters: TemplateParameter[];
  /** `project` for the project's own, `chainwright` for Chainwright's. */
  origin: 'project' | 'chainwright';
}

export interface BrokenTemplate {
  name: string;
  origin: 'project' | 'chainwright';
  issues: Issue[];
}

/** Body of POST /v1/projects/:projectId/templates/:name/flow. */
export const MakeFlowBody = z.strictObject({
  values: z.record(z.string(), z.string().max(2000, 'a value is at most 2000 characters')).default({}),
});
type MakeFlowBody = z.infer<typeof MakeFlowBody>;

@Controller('projects/:projectId/templates')
export class TemplatesController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  /** The project's folder first, so its templates hide Chainwright's of the same name. */
  private async templates(principal: Principal, ref: string): Promise<{ files: Map<string, string>; own: string }> {
    const project = await findProject(this.db, ref, principal);
    const { folder } = await projectFlows(this.config, project);
    const own = join(folder, PROJECT_TEMPLATES);
    return { files: await findTemplates([own, BUILT_IN_TEMPLATES]), own };
  }

  /** GET /v1/projects/:projectId/templates: every template with its parameters; ones with mistakes apart. */
  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<{ templates: TemplateEntry[]; broken: BrokenTemplate[] }> {
    const { files, own } = await this.templates(principal, ref);
    const templates: TemplateEntry[] = [];
    const broken: BrokenTemplate[] = [];
    for (const [name, file] of files) {
      const loaded = await loadTemplate(name, file);
      const origin = file.startsWith(own) ? 'project' : 'chainwright';
      if (loaded.template) templates.push({ ...loaded.template, origin });
      else broken.push({ name, origin, issues: loaded.issues });
    }
    // The project's own first, then by name.
    templates.sort((a, b) => (a.origin === b.origin ? a.name.localeCompare(b.name) : a.origin === 'project' ? -1 : 1));
    return { templates, broken };
  }

  /**
   * POST /v1/projects/:projectId/templates/:name/flow: the flow the template makes with these values. Nothing is
   * saved; save it with PUT .../flows/source.
   */
  @Post(':name/flow')
  @HttpCode(200)
  async make(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('name') name: string,
    @Body(new ZodPipe(MakeFlowBody)) body: MakeFlowBody,
  ): Promise<{ template: string; file: string; content: string }> {
    const { files } = await this.templates(principal, ref);
    const file = files.get(name);
    if (!file) {
      throw new ApiError(404, 'template_not_found', `There is no template "${name}". Templates: ${[...files.keys()].join(', ') || 'none'}.`);
    }
    const loaded: LoadedTemplate = await loadTemplate(name, file);
    if (!loaded.template) {
      throw new ApiError(409, 'template_invalid', `The ${name} template has mistakes, so it cannot make a flow. Fix the template file first.`, { issues: loaded.issues });
    }
    const made = renderTemplate(loaded.source, loaded.template, body.values, { madeWith: 'the studio' });
    if ('problems' in made) {
      const issues = made.problems.map((message) => {
        const parameter = Object.keys(made.byParameter).find((p) => made.byParameter[p] === message);
        return { field: parameter ? `values.${parameter}` : 'values', message };
      });
      throw new ApiError(400, 'template_values', `Some values are missing or wrong: ${made.problems.join(' ')}`, { issues });
    }
    return { template: name, file: `${name}.flow.yaml`, content: made.content };
  }
}
