/**
 * Process templates (build plan 13.1, ADR 0049). A template is a flow file with a `template:` section that names it,
 * describes it and lists its parameters. Text values in the flow use a parameter as `{{name}}`; a value that is
 * exactly `{{name}}` of a number parameter becomes a number. Rendering fills in the values, drops the `template:`
 * section and keeps the rest of the file, comments included. `${...}` is left alone: it is filled in when the flow
 * runs, not when it is made.
 */
import { isMap, isScalar, parseDocument, visit, type Document, type Scalar } from 'yaml';
import { parseFlow } from './parse.js';
import type { Issue } from './validate.js';

/** Where templates are found by name: `<name>.template.yaml`. */
export const TEMPLATE_SUFFIX = '.template.yaml';
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const TEMPLATE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;
const ONLY_PLACEHOLDER = /^\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}$/;

export interface TemplateParameter {
  name: string;
  /** What to give, in plain words; `cw new` asks with it. */
  description: string;
  /** `text` (default) or `number`. */
  type: 'text' | 'number';
  /** Used when no value is given. */
  default?: string | number;
  /** One of these, when given. */
  choices?: (string | number)[];
  /** A value that shows what to give, for a parameter with no default; also used to check the template. */
  example?: string | number;
}

export interface Template {
  /** Lowercase letters, digits and dashes; the file is `<name>.template.yaml`. */
  name: string;
  /** What the made flow is called, for lists. */
  title: string;
  description: string;
  parameters: TemplateParameter[];
}

export interface TemplateResult {
  /** Present when the template has no errors. */
  template: Template | undefined;
  issues: Issue[];
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const issue = (path: string, message: string): Issue => ({ level: 'error', path, message });

/** The `{{name}}` placeholders in the flow part of a template document, in order of first use. */
function placeholders(doc: Document): string[] {
  const used: string[] = [];
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === 'template') return visit.SKIP;
      return undefined;
    },
    Scalar(_, node) {
      if (typeof node.value !== 'string') return;
      for (const m of node.value.matchAll(PLACEHOLDER)) if (m[1] && !used.includes(m[1])) used.push(m[1]);
    },
  });
  return used;
}

function readParameter(raw: unknown, i: number, issues: Issue[]): TemplateParameter | undefined {
  const at = `template.parameters[${i}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push(issue(at, 'Each parameter is a map with name and description, for example { name: agent, description: The agent number }'));
    return undefined;
  }
  const p = raw as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (!['name', 'description', 'type', 'default', 'choices', 'example'].includes(k)) issues.push(issue(`${at}.${k}`, `Unknown parameter key "${k}". Use name, description, type, default, choices or example`));
  }
  if (!text(p['name']) || !PARAM_NAME.test(p['name'])) {
    issues.push(issue(`${at}.name`, 'A parameter needs a name of letters, digits and _, starting with a letter, such as agentNumber'));
    return undefined;
  }
  const name = p['name'];
  if (!text(p['description'])) issues.push(issue(`${at}.description`, `Parameter "${name}" needs a description: it is what cw new asks`));
  const type = p['type'] ?? 'text';
  if (type !== 'text' && type !== 'number') issues.push(issue(`${at}.type`, `Parameter "${name}": type is text or number`));
  const scalar = (v: unknown): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
  for (const k of ['default', 'example'] as const) {
    if (p[k] !== undefined && !scalar(p[k])) issues.push(issue(`${at}.${k}`, `Parameter "${name}": ${k} is a text or a number`));
  }
  if (p['choices'] !== undefined && (!Array.isArray(p['choices']) || p['choices'].length === 0 || !p['choices'].every(scalar))) {
    issues.push(issue(`${at}.choices`, `Parameter "${name}": choices is a list of texts or numbers`));
  }
  const out: TemplateParameter = { name, description: text(p['description']) ? p['description'] : '', type: type === 'number' ? 'number' : 'text' };
  if (scalar(p['default'])) out.default = p['default'];
  if (scalar(p['example'])) out.example = p['example'];
  if (Array.isArray(p['choices']) && p['choices'].every(scalar)) out.choices = p['choices'] as (string | number)[];
  if (out.default === undefined && out.example === undefined) {
    issues.push(issue(at, `Parameter "${name}" needs a default or an example, so the template can be checked`));
  }
  return out;
}

/** Reads a template's `template:` section and checks its placeholders; `expectedName` is the name its file gives it. */
export function parseTemplate(source: string, expectedName?: string): TemplateResult {
  // Unquoted, {{name}} is a YAML map, not text: say so before YAML reads it as one.
  const lines = source.split(/\r?\n/);
  const unquoted = lines.findIndex((l) => /(:\s+|^\s*-\s+|\[\s*|,\s*)\{\{/.test(l.replace(/#.*$/, '')));
  if (unquoted >= 0) {
    return { template: undefined, issues: [{ ...issue('', 'A value that starts with {{ must be quoted, for example "{{amount}}"'), line: unquoted + 1 }] };
  }
  const doc = parseDocument(source, { prettyErrors: false });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]?.message.split('\n')[0] ?? 'it is not valid YAML';
    return { template: undefined, issues: [issue('', `YAML: ${first}. A value that starts with {{ must be quoted, for example "{{amount}}"`)] };
  }
  const issues: Issue[] = [];
  const section = doc.get('template');
  if (!isMap(section)) return { template: undefined, issues: [issue('template', 'A template starts with a template: section (name, title, description, parameters)')] };
  const meta = section.toJSON() as Record<string, unknown>;
  for (const k of Object.keys(meta)) {
    if (!['name', 'title', 'description', 'parameters'].includes(k)) issues.push(issue(`template.${k}`, `Unknown key "${k}". Use name, title, description or parameters`));
  }
  if (!text(meta['name']) || !TEMPLATE_NAME.test(meta['name'])) issues.push(issue('template.name', 'A template needs a name of lowercase letters, digits and dashes, such as cash-out'));
  else if (expectedName !== undefined && meta['name'] !== expectedName) issues.push(issue('template.name', `The template is named "${meta['name']}" but its file is ${expectedName}${TEMPLATE_SUFFIX}; make them the same`));
  if (!text(meta['title'])) issues.push(issue('template.title', 'A template needs a title, such as Agent cash-out'));
  if (!text(meta['description'])) issues.push(issue('template.description', 'A template needs a description: what the made test checks'));
  const rawParams = meta['parameters'] ?? [];
  if (!Array.isArray(rawParams)) issues.push(issue('template.parameters', 'parameters is a list'));
  const parameters = (Array.isArray(rawParams) ? rawParams : []).map((p, i) => readParameter(p, i, issues)).filter((p): p is TemplateParameter => p !== undefined);
  const seen = new Set<string>();
  for (const p of parameters) {
    if (seen.has(p.name)) issues.push(issue('template.parameters', `Parameter "${p.name}" is listed twice`));
    seen.add(p.name);
  }
  const used = placeholders(doc);
  for (const u of used) if (!seen.has(u)) issues.push(issue('', `{{${u}}} is used but not listed under template.parameters`));
  for (const p of parameters) if (!used.includes(p.name)) issues.push(issue('template.parameters', `Parameter "${p.name}" is listed but the flow never uses {{${p.name}}}`));

  if (issues.length > 0) return { template: undefined, issues };
  const template: Template = { name: meta['name'] as string, title: meta['title'] as string, description: meta['description'] as string, parameters };
  // The flow made with the defaults and examples must be valid.
  const sample = renderTemplate(source, template, Object.fromEntries(parameters.map((p) => [p.name, String(p.default ?? p.example)])));
  if ('problems' in sample) return { template: undefined, issues: sample.problems.map((m) => issue('', m)) };
  const flowIssues = parseFlow(sample.content).issues.filter((i) => i.level === 'error');
  if (flowIssues.length > 0) {
    return { template: undefined, issues: flowIssues.map((i) => ({ ...i, message: `With the defaults and examples, the flow is not valid: ${i.path ? `${i.path}: ` : ''}${i.message}` })) };
  }
  return { template, issues: [] };
}

/** Each parameter's value from what was given (text), checked; problems say what to give instead. */
export function templateValues(
  template: Template,
  given: Record<string, string>,
): { values: Record<string, string | number> } | { problems: string[]; byParameter: Record<string, string> } {
  const problems: string[] = [];
  /** The problem with each parameter's value, for forms that show it next to the field. */
  const byParameter: Record<string, string> = {};
  const problem = (name: string, message: string): void => {
    problems.push(message);
    byParameter[name] = message;
  };
  for (const k of Object.keys(given)) {
    if (!template.parameters.some((p) => p.name === k)) problems.push(`The ${template.name} template has no parameter "${k}". Its parameters: ${template.parameters.map((p) => p.name).join(', ') || 'none'}.`);
  }
  const values: Record<string, string | number> = {};
  for (const p of template.parameters) {
    const raw = given[p.name] ?? (p.default === undefined ? undefined : String(p.default));
    if (raw === undefined || raw.trim() === '') {
      problem(p.name, `Give ${p.name}: ${p.description}${p.example !== undefined ? ` (for example ${p.example})` : ''}.`);
      continue;
    }
    if (/[\r\n]/.test(raw)) {
      problem(p.name, `${p.name} must be one line.`);
      continue;
    }
    const value: string | number = p.type === 'number' ? Number(raw) : raw;
    if (p.type === 'number' && (raw.trim() === '' || !Number.isFinite(value))) {
      problem(p.name, `${p.name} must be a number, not "${raw}".`);
      continue;
    }
    if (p.choices && !p.choices.some((c) => String(c) === String(value))) {
      problem(p.name, `${p.name} must be one of ${p.choices.join(', ')}, not "${raw}".`);
      continue;
    }
    values[p.name] = value;
  }
  return problems.length > 0 ? { problems, byParameter } : { values };
}

/**
 * The flow a template makes with these values: placeholders filled in, the `template:` section dropped, a comment
 * saying where it came from. Comments and layout of the rest stay as they are.
 */
export function renderTemplate(
  source: string,
  template: Template,
  given: Record<string, string>,
  options: { madeWith?: string } = {},
): { content: string } | { problems: string[]; byParameter: Record<string, string> } {
  const checked = templateValues(template, given);
  if ('problems' in checked) return checked;
  const { values } = checked;
  const doc = parseDocument(source);
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === 'template') return visit.SKIP;
      return undefined;
    },
    Scalar(_, node: Scalar) {
      if (typeof node.value !== 'string' || !node.value.includes('{{')) return;
      const only = ONLY_PLACEHOLDER.exec(node.value)?.[1];
      if (only !== undefined && typeof values[only] === 'number') {
        node.value = values[only];
        node.type = 'PLAIN';
        return;
      }
      node.value = node.value.replace(PLACEHOLDER, (_m, name: string) => String(values[name]));
    },
  });
  // The file's opening comment sits on the template: key; it moves to the top of the made flow.
  const section = isMap(doc.contents) ? doc.contents.items.find((p) => isScalar(p.key) && p.key.value === 'template') : undefined;
  const opening = [doc.commentBefore, section && isScalar(section.key) ? section.key.commentBefore : undefined].filter(Boolean).join('\n');
  doc.delete('template');
  const made = ` Made from the ${template.name} template with ${options.madeWith ?? 'cw new'}. Review the values, then run it.`;
  doc.commentBefore = opening ? `${made}\n\n${opening}` : made;
  const first = isMap(doc.contents) ? doc.contents.items[0] : undefined;
  if (first && isScalar(first.key)) first.key.spaceBefore = false;
  return { content: doc.toString({ lineWidth: 0 }) };
}
