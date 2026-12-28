/**
 * Finding process templates on disk (build plan 13.1 and 13.3, ADR 0049 and 0050). `cw new` and the API both look
 * in a list of folders, first folder first, and then in Chainwright's own templates.
 */
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTemplate, TEMPLATE_SUFFIX, type Issue, type Template } from '@chainwright/flow-schema';

/** Chainwright's own templates: templates/ at the repository root (/app/templates in the API image). */
export const BUILT_IN_TEMPLATES = fileURLToPath(new URL('../../../templates/', import.meta.url));

/** Every template name in the folders, first folder first; a name in an earlier folder hides a later one. */
export async function findTemplates(folders: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const folder of folders) {
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const n of names.sort()) {
      if (!n.endsWith(TEMPLATE_SUFFIX)) continue;
      const name = n.slice(0, -TEMPLATE_SUFFIX.length);
      if (!found.has(name)) found.set(name, resolve(folder, n));
    }
  }
  return found;
}

export interface LoadedTemplate {
  name: string;
  file: string;
  source: string;
  /** Present when the template has no mistakes. */
  template: Template | undefined;
  issues: Issue[];
}

/** Reads and checks one template file. */
export async function loadTemplate(name: string, file: string): Promise<LoadedTemplate> {
  const source = await readFile(file, 'utf8');
  const { template, issues } = parseTemplate(source, name);
  return { name, file, source, template, issues };
}
