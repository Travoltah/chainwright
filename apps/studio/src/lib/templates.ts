/**
 * New test from a template (build plan 13.3, ADR 0050): the form's fields from a template's parameters, the values
 * from a filled-in form, and where the made flow is saved.
 */
import { noErrors, type FormErrors } from './forms.ts';

export interface TemplateParameter {
  name: string;
  description: string;
  type: 'text' | 'number';
  default?: string | number;
  choices?: (string | number)[];
  example?: string | number;
}

/** One entry of GET /v1/projects/:projectId/templates. */
export interface TemplateEntry {
  name: string;
  title: string;
  description: string;
  parameters: TemplateParameter[];
  origin: 'project' | 'chainwright';
}

export interface BrokenTemplate {
  name: string;
  origin: 'project' | 'chainwright';
  issues: { message: string; line?: number }[];
}

/** A form field for one parameter. Its input is named `v.<parameter>`. */
export interface TemplateField {
  id: string;
  name: string;
  label: string;
  /** What to give, when the label alone does not say it. */
  hint: string;
  kind: 'text' | 'number' | 'choice';
  choices: string[];
  /** Filled in at the start: the default, or empty. */
  start: string;
  /** Shown in an empty field: the example. */
  placeholder: string;
  required: boolean;
}

/** "msisdn" → "Msisdn", "otherNumberChoice" → "Other number choice". */
export function labelOf(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function templateFields(template: TemplateEntry): TemplateField[] {
  return template.parameters.map((p) => {
    const required = p.default === undefined;
    const hint = [p.description, p.default !== undefined ? `Leave as ${p.default} unless your system differs.` : ''].filter(Boolean).join(' ');
    return {
      id: `tp-${p.name}`,
      name: `v.${p.name}`,
      label: labelOf(p.name),
      hint,
      kind: p.choices ? 'choice' : p.type === 'number' ? 'number' : 'text',
      choices: (p.choices ?? []).map(String),
      start: p.default === undefined ? '' : String(p.default),
      placeholder: p.example === undefined ? '' : `For example ${p.example}`,
      required,
    };
  });
}

/** The values to send: every `v.<parameter>` field that is not empty, trimmed. */
export function templateValuesFrom(entries: Iterable<[string, unknown]>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (!key.startsWith('v.') || typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value !== '') values[key.slice(2)] = value;
  }
  return values;
}

/** The file the made flow is saved as, checked: inside the project folder and ending in .flow.yaml. */
export function templateFile(raw: string): { file: string } | { problem: string } {
  const file = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (file === '') return { problem: 'Give the file to save the test as, for example payments/cash-out.flow.yaml.' };
  if (!/\.flow\.ya?ml$/.test(file)) return { problem: 'The file must end in .flow.yaml, so Chainwright finds it as a test.' };
  if (file.split('/').some((part) => part === '..' || part === '')) return { problem: 'The file must be inside the project folder: no "..", and no empty folder names.' };
  return { file };
}

/**
 * The API's problems with the values (`details.issues`, with field `values.<parameter>`), placed next to the
 * matching fields; others go at the top of the form.
 */
export function templateErrors(status: number, body: unknown): FormErrors {
  const error = (body as { error?: { message?: string; details?: { issues?: { field?: string; message: string }[] } } } | null)?.error;
  const errors = noErrors();
  const issues = error?.details?.issues;
  if (status === 400 && Array.isArray(issues) && issues.length > 0) {
    for (const issue of issues) {
      const parameter = issue.field?.startsWith('values.') ? issue.field.slice('values.'.length) : undefined;
      if (parameter) errors.fields[`v.${parameter}`] = issue.message;
      else errors.general.push(issue.message);
    }
    return errors;
  }
  errors.general.push(error?.message ?? `The API answered ${status}. Try again.`);
  return errors;
}
