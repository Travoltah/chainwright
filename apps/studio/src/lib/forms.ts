/**
 * Turning the studio's project and environment forms into API requests and back, and putting the API's
 * validation messages next to the field they are about (build plan slice 4.2).
 */
import { parse, stringify } from 'yaml';

/** One problem the API reported, as in `error.details.issues`. */
export interface FieldIssue {
  field: string;
  message: string;
}

/** Problems keyed by form field; `general` holds the ones that belong to no single field. */
export interface FormErrors {
  fields: Record<string, string>;
  general: string[];
}

/** What a form action returns to the page. */
export interface FormState {
  errors?: FormErrors;
  /** The values the person entered, so a refused form keeps them. */
  values?: Record<string, string>;
}

export const noErrors = (): FormErrors => ({ fields: {}, general: [] });

/** A suggested project slug from its name: "Payments QA" -> "payments-qa". */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

/** One setting row in the environment form. `json` rows hold a number, true/false, a list or a map. */
export interface SettingRow {
  key: string;
  value: string;
  kind: 'text' | 'json';
}

export interface EnvironmentForm {
  name: string;
  settings: SettingRow[];
  secrets: string[];
  /** The data:, databases:, web:, ussd:, sms:, mobile: and perf: sections, as YAML. */
  advanced: string;
}

export interface EnvironmentView {
  name: string;
  env?: Record<string, unknown>;
  data?: Record<string, unknown>;
  databases?: Record<string, unknown>;
  web?: Record<string, unknown>;
  ussd?: Record<string, unknown>;
  sms?: Record<string, unknown>;
  mobile?: Record<string, unknown>;
  perf?: Record<string, unknown>;
  secrets: string[];
}

const ADVANCED = ['data', 'databases', 'web', 'ussd', 'sms', 'mobile', 'perf'] as const;
/** The API's rule for secret names, checked here too so one save reports every problem. */
const SECRET_NAME = /^[a-z0-9_]+$/;

/** An environment from the API, as the form shows it. */
export function formFromEnvironment(e: EnvironmentView): EnvironmentForm {
  const settings: SettingRow[] = Object.entries(e.env ?? {}).map(([key, value]) =>
    typeof value === 'string' ? { key, value, kind: 'text' } : { key, value: JSON.stringify(value), kind: 'json' },
  );
  const advanced: Record<string, unknown> = {};
  for (const section of ADVANCED) if (e[section] && Object.keys(e[section]).length > 0) advanced[section] = e[section];
  return { name: e.name, settings, secrets: [...e.secrets], advanced: Object.keys(advanced).length > 0 ? stringify(advanced) : '' };
}

/** Field names used for errors on setting rows and secrets. */
export const settingField = (index: number): string => `setting:${index}`;
export const secretField = (index: number): string => `secret:${index}`;

/**
 * The request body for `PUT .../environments/:name`, or the problems that stop the studio sending it. Blank rows are
 * skipped; problems the API checks itself (secret values, names) are left to the API.
 */
export function environmentBody(form: EnvironmentForm): { body?: Record<string, unknown>; errors: FormErrors } {
  const errors = noErrors();
  const env: Record<string, unknown> = {};
  const seen = new Map<string, number>();
  form.settings.forEach((row, i) => {
    const key = row.key.trim();
    if (key === '' && row.value.trim() === '') return;
    if (key === '') {
      errors.fields[settingField(i)] = 'Give this setting a name, for example baseUrl.';
      return;
    }
    if (seen.has(key)) {
      errors.fields[settingField(i)] = `"${key}" is already used in row ${(seen.get(key) ?? 0) + 1}. Each setting needs its own name.`;
      return;
    }
    seen.set(key, i);
    if (row.kind === 'json') {
      try {
        env[key] = JSON.parse(row.value);
      } catch {
        errors.fields[settingField(i)] = `The value of ${key} is not valid. Use a number, true or false, or a list or map in JSON.`;
      }
    } else {
      env[key] = row.value;
    }
  });

  const secrets: string[] = [];
  form.secrets.forEach((raw, i) => {
    const name = raw.trim();
    if (name === '') return;
    if (!SECRET_NAME.test(name)) errors.fields[secretField(i)] = 'Secret names use lowercase letters, digits and underscores, for example login_pin.';
    else if (secrets.includes(name)) errors.fields[secretField(i)] = `"${name}" is listed twice.`;
    else secrets.push(name);
  });

  const body: Record<string, unknown> = { env, secrets };
  if (form.advanced.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = parse(form.advanced);
    } catch (e) {
      errors.fields['advanced'] = `This is not valid YAML: ${(e as Error).message.split('\n')[0]}`;
    }
    if (parsed !== undefined && parsed !== null) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.fields['advanced'] = 'Write the sections as a map, starting with data:, databases:, web:, ussd:, sms:, mobile: or perf:.';
      } else {
        for (const [section, content] of Object.entries(parsed)) {
          if ((ADVANCED as readonly string[]).includes(section)) body[section] = content;
          else errors.fields['advanced'] = `"${section}" is not a section here. Use data:, databases:, web:, ussd:, sms:, mobile: or perf: (settings and secrets have their own fields).`;
        }
      }
    }
  }
  const failed = Object.keys(errors.fields).length > 0 || errors.general.length > 0;
  return failed ? { errors } : { body, errors };
}

/**
 * Puts each API issue next to its field. `env.<key>` goes to that setting's row, `secrets.<n>` to that secret,
 * data/databases/web/ussd/sms/mobile/perf to the advanced box, and project fields (`name`, `slug`, `flowsPath`) to themselves.
 */
export function placeIssues(issues: FieldIssue[], form?: EnvironmentForm): FormErrors {
  const out = noErrors();
  const add = (field: string, message: string): void => {
    out.fields[field] = out.fields[field] ? `${out.fields[field]} ${message}` : message;
  };
  for (const issue of issues) {
    const [head, second] = issue.field.split('.');
    if (form && head === 'env' && second !== undefined) {
      const index = form.settings.findIndex((r) => r.key.trim() === second);
      if (index >= 0) {
        add(settingField(index), issue.message);
        continue;
      }
    }
    if (form && head === 'secrets' && second !== undefined) {
      const names = form.secrets.map((s) => s.trim()).filter((s) => s !== '');
      const index = form.secrets.findIndex((s) => s.trim() === names[Number(second)]);
      if (index >= 0) {
        add(secretField(index), issue.message);
        continue;
      }
    }
    if (head !== undefined && (ADVANCED as readonly string[]).includes(head)) {
      add('advanced', issue.message);
      continue;
    }
    if (head === 'name' || head === 'slug' || head === 'flowsPath') {
      add(head, issue.message);
      continue;
    }
    out.general.push(issue.message);
  }
  return out;
}

/** The issues in an API error body, or one general message. */
export function errorsFromApi(status: number, body: unknown, form?: EnvironmentForm): FormErrors {
  const error = (body as { error?: { message?: string; details?: { issues?: FieldIssue[] } } }).error;
  const issues = error?.details?.issues;
  if (status === 400 && Array.isArray(issues) && issues.length > 0) {
    const placed = placeIssues(issues, form);
    return placed;
  }
  return { fields: {}, general: [error?.message ?? `The API answered ${status}. Try again.`] };
}
