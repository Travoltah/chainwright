/**
 * A project's Jira link in the studio (build plan slice 5.5b, ADR 0033): reading the link form, putting the API's
 * answers next to its fields, and saying what happens to failed runs.
 */
import { noErrors, type FieldIssue, type FormErrors } from './forms.ts';

/** Where failed runs file issues, as GET /v1/projects/:p/jira returns it. Never the token: only its secret's name. */
export interface JiraView {
  site: string;
  projectKey: string;
  issueType: string;
  email: string;
  tokenSecret: string;
  labels: string[];
  since: string;
}

/** What the person typed into the Jira form. */
export interface JiraForm {
  site: string;
  projectKey: string;
  issueType: string;
  email: string;
  tokenSecret: string;
  labels: string;
}

export function jiraForm(view: JiraView | null | undefined): JiraForm {
  if (!view) return { site: '', projectKey: '', issueType: 'Bug', email: '', tokenSecret: 'jira_api_token', labels: '' };
  return { site: view.site, projectKey: view.projectKey, issueType: view.issueType, email: view.email, tokenSecret: view.tokenSecret, labels: view.labels.join(', ') };
}

/** The body for PUT .../jira, or the problems that stop the studio sending it. */
export function jiraBody(form: JiraForm): { body?: Record<string, unknown>; errors: FormErrors } {
  const errors = noErrors();
  let site = form.site.trim().replace(/\/+$/, '');
  if (site && !/^[a-z]+:\/\//i.test(site)) site = `https://${site}`;
  // A link to a page of the site still names it.
  const m = /^(https?:\/\/[^/\s]+)/i.exec(site);
  if (!form.site.trim()) errors.fields['site'] = 'Enter the Jira site, for example acme.atlassian.net.';
  else if (!m) errors.fields['site'] = 'Enter the Jira site as its address, for example https://acme.atlassian.net.';
  const projectKey = form.projectKey.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{1,9}$/.test(projectKey)) errors.fields['projectKey'] = 'Enter the project key: the letters before the issue numbers, such as PAY in PAY-12.';
  const email = form.email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.fields['email'] = 'Enter the email address of the Jira account the API token belongs to.';
  const tokenSecret = form.tokenSecret.trim() || 'jira_api_token';
  if (!/^[a-z0-9_]+$/.test(tokenSecret)) errors.fields['tokenSecret'] = 'Use lower-case letters, digits and underscores, such as jira_api_token.';
  const labels = form.labels
    .split(/[\n,]/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (labels.some((l) => /\s/.test(l))) errors.fields['labels'] = 'Labels cannot contain spaces; separate them with commas.';
  if (Object.keys(errors.fields).length > 0 || !m) return { errors };
  return { body: { site: m[1], projectKey, issueType: form.issueType.trim() || 'Bug', email, tokenSecret, labels }, errors };
}

const FIELD_OF_CODE: Record<string, string> = {
  jira_token_missing: 'tokenSecret',
  jira_auth: 'tokenSecret',
  jira_project_not_found: 'projectKey',
  jira_issue_type: 'issueType',
  jira_unreachable: 'site',
};

/** Puts the API's answers to PUT .../jira next to the field they are about. */
export function jiraErrors(status: number, body: unknown): FormErrors {
  const error = (body as { error?: { code?: string; message?: string; details?: { issues?: FieldIssue[] } } }).error;
  const out = noErrors();
  const issues = error?.details?.issues;
  if (status === 400 && Array.isArray(issues) && issues.length > 0) {
    for (const issue of issues) {
      const head = issue.field.split('.')[0] ?? '';
      if (['site', 'projectKey', 'issueType', 'email', 'tokenSecret', 'labels'].includes(head)) out.fields[head] = issue.message;
      else out.general.push(issue.message);
    }
    return out;
  }
  const message = error?.message ?? `The API answered ${status}. Try again.`;
  const field = FIELD_OF_CODE[error?.code ?? ''];
  if (field) out.fields[field] = message;
  else out.general.push(message);
  return out;
}

/** One sentence saying where failed runs go. */
export function jiraText(view: JiraView | null | undefined): string {
  if (!view) return 'Off: failed runs file no Jira issues.';
  return `Each failing test of a failed run is filed in ${view.projectKey} on ${view.site.replace(/^https?:\/\//, '')} as a ${view.issueType}; while its issue is open, later failures are added to it as comments.`;
}
