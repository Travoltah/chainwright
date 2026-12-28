/**
 * cw new (build plan 13.1, ADR 0049): makes a flow file from a process template.
 *
 *   cw new                                   lists the templates
 *   cw new --template <name> [--set k=v]...  makes <name>.flow.yaml, asking for values not given (in a terminal)
 *
 * Templates are `<name>.template.yaml` files: Chainwright's own in the repository's templates/ folder, and a team's
 * in the folder --templates names, which is looked in first.
 */
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCompiled, parseFlow, parseTemplate, renderTemplate, TEMPLATE_SUFFIX, type Template } from '@chainwright/flow-schema';
import { EXIT, UsageError, describeIssue, paint, type Io } from './shared.js';

/** Chainwright's own templates: templates/ at the repository root. */
export const BUILT_IN_TEMPLATES = fileURLToPath(new URL('../../../templates/', import.meta.url));

interface NewArgs {
  template?: string;
  set: Record<string, string>;
  out?: string;
  force: boolean;
  folders: string[];
}

function parseArgs(args: string[]): NewArgs {
  const out: NewArgs = { set: {}, force: false, folders: [] };
  const value = (i: number, what: string): string => {
    const v = args[i];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${args[i - 1]} needs ${what}`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--template') out.template = value(++i, 'a template name, e.g. --template cash-out');
    else if (a === '--set') {
      const pair = value(++i, 'name=value, e.g. --set agent=40211');
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new UsageError(`--set needs name=value, e.g. --set agent=40211 (got "${pair}")`);
      out.set[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (a === '--out') out.out = value(++i, 'a file, e.g. --out flows/cash-out.flow.yaml');
    else if (a === '--templates') out.folders.push(value(++i, 'a folder of *.template.yaml files'));
    else if (a === '--force') out.force = true;
    else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else throw new UsageError(`cw new takes options only; did you mean --template ${a}?`);
  }
  return out;
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** Every template name in the folders, first folder first; a name in an earlier folder hides a later one. */
async function templateFiles(folders: string[]): Promise<Map<string, string>> {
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

async function listTemplates(files: Map<string, string>, io: Io): Promise<number> {
  if (files.size === 0) {
    io.err('No templates found. Give a folder of *.template.yaml files with --templates.');
    return EXIT.usage;
  }
  io.out('Templates (cw new --template <name>):');
  for (const [name, file] of files) {
    const t = parseTemplate(await readFile(file, 'utf8'), name).template;
    io.out(`  ${paint(io, 1, name.padEnd(16))} ${t ? `${t.title}: ${t.description}` : paint(io, 31, 'has mistakes; cw new --template shows them')}`);
  }
  return EXIT.ok;
}

/** Asks for each parameter not given, in a terminal; Enter keeps the default. */
async function ask(template: Template, given: Record<string, string>, io: Io): Promise<Record<string, string>> {
  if (!io.ask) return given;
  const values = { ...given };
  io.out(`${template.title}: ${template.description}`);
  for (const p of template.parameters) {
    if (values[p.name] !== undefined) continue;
    const hint = p.default !== undefined ? ` [${p.default}]` : p.example !== undefined ? ` (for example ${p.example})` : '';
    const choices = p.choices ? ` (${p.choices.join(', ')})` : '';
    const answer = (await io.ask(`${p.description}${choices}${hint}: `))?.trim();
    if (answer) values[p.name] = answer;
  }
  return values;
}

export async function newCommand(args: string[], io: Io): Promise<number> {
  const opts = parseArgs(args);
  const folders = [...opts.folders.map((f) => resolve(io.cwd, f)), BUILT_IN_TEMPLATES];
  const files = await templateFiles(folders);
  if (!opts.template) return listTemplates(files, io);

  const file = files.get(opts.template);
  if (!file) {
    io.err(`There is no template "${opts.template}". Templates: ${[...files.keys()].join(', ') || 'none'}. Run "cw new" to see what each makes.`);
    return EXIT.usage;
  }
  const source = await readFile(file, 'utf8');
  const parsed = parseTemplate(source, opts.template);
  if (!parsed.template) {
    io.err(`${paint(io, 31, '✗')} The template ${basename(file)} has mistakes:`);
    for (const i of parsed.issues) io.err(describeIssue(basename(file), i, io));
    return EXIT.failed;
  }
  const template = parsed.template;

  const target = resolve(io.cwd, opts.out ?? `${template.name}.flow.yaml`);
  if (!/\.flow\.ya?ml$/.test(target)) throw new UsageError(`--out must end in .flow.yaml, so cw run and cw validate find it (got ${opts.out}).`);
  if (!opts.force && (await exists(target))) {
    throw new UsageError(`${relative(io.cwd, target) || target} already exists. Choose another file with --out, or add --force to replace it.`);
  }

  const made = renderTemplate(source, template, await ask(template, opts.set, io));
  if ('problems' in made) {
    for (const p of made.problems) io.err(p);
    io.err(`Give each with --set name=value, for example: cw new --template ${template.name}${template.parameters
      .filter((p) => p.default === undefined)
      .map((p) => ` --set ${p.name}=${p.example ?? '...'}`)
      .join('')}`);
    return EXIT.usage;
  }
  await writeFile(target, made.content, 'utf8');

  const rel = relative(io.cwd, target) || target;
  const flow = parseFlow(made.content);
  const errors = flow.issues.filter((i) => i.level === 'error');
  if (errors.length > 0) {
    io.err(`${paint(io, 31, '✗')} Wrote ${rel}, but it is not valid with these values:`);
    for (const i of errors) io.err(describeIssue(rel, i, io));
    return EXIT.failed;
  }
  io.out(`${paint(io, 32, '✓')} Wrote ${rel} from the ${template.name} template.`);
  const plain = flow.flow ? [...flow.flow.setup, ...flow.flow.steps, ...flow.flow.teardown].filter((s) => !isCompiled(s)).map((s) => s.id) : [];
  if (plain.length > 0) {
    const which = plain.length === 1 ? `Step ${plain[0]} is` : `Steps ${plain.join(', ')} are`;
    io.out(`  ${which} in plain English. Before the run, have the AI Author write the details: cw author ${rel} --write`);
  }
  io.out(`  Next: cw validate ${rel}, then cw run ${rel} --env-file <your environment>.`);
  return EXIT.ok;
}
