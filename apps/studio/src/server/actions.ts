'use server';
/**
 * Form actions for projects and environments (build plan slice 4.2). Each calls the API as the signed-in person;
 * the API checks their role again. Problems go back to the form, next to the field they are about.
 */
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { environmentBody, errorsFromApi, noErrors, type EnvironmentForm, type FormState } from '../lib/forms';
import { checksBody, checksErrors, repositoryBody, repositoryErrors, type ChecksForm, type PullRequestRef } from '../lib/repository';
import { authorBody, type AuthorRequest } from '../lib/editor';
import { jiraBody, jiraErrors, type JiraForm } from '../lib/jira';
import { addChannel, addRule, notificationErrors, removeChannel, removeRule, type ChannelForm, type NotificationsBody, type RuleForm } from '../lib/notifications';
import { rerunBody, startRunBody, type RunDetail } from '../lib/runs';
import { dataSetBody } from '../lib/data-sets';
import { acceptedQuery, type AcceptedFix } from '../lib/heal';
import { flowHref } from '../lib/flows';
import { recordingFile, type RecordingInput } from '../lib/recorder';
import { templateErrors, templateFile, templateValuesFrom } from '../lib/templates';
import { personBody, personErrors } from '../lib/people';
import { callApi, loadNotifications } from './studio';

const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const enc = encodeURIComponent;
const text = (data: FormData, name: string): string => String(data.get(name) ?? '');

export async function createProject(_prev: FormState, data: FormData): Promise<FormState> {
  const values = { name: text(data, 'name').trim(), slug: text(data, 'slug').trim(), flowsPath: text(data, 'flowsPath').trim() };
  if (values.slug === 'new') {
    const errors = noErrors();
    errors.fields['slug'] = 'The studio uses "new" for its own pages. Choose another slug.';
    return { errors, values };
  }
  const res = await callApi<unknown>('/v1/projects', '/projects/new', { method: 'POST', body: values });
  if (res.status !== 201) return { errors: errorsFromApi(res.status, res.body), values };
  redirect(`/projects/${enc(values.slug)}?created=1`);
}

export async function updateProject(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const values = { name: text(data, 'name').trim(), flowsPath: text(data, 'flowsPath').trim() };
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}`, here, { method: 'PATCH', body: values });
  if (res.status !== 200) return { errors: errorsFromApi(res.status, res.body), values };
  redirect(`${here}?saved=1`);
}

export async function deleteProject(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const confirm = text(data, 'confirm').trim();
  if (confirm !== project) {
    const errors = noErrors();
    errors.fields['confirm'] = `Type ${project} to confirm.`;
    return { errors, values: { confirm } };
  }
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}`, `/projects/${enc(project)}/settings`, { method: 'DELETE' });
  if (res.status !== 204) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`/?deleted=${enc(project)}`);
}

/** Links the project to a GitHub, GitLab or Bitbucket repository, or changes the link. The API pulls it and checks the folder first. */
export async function linkRepository(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const values = { provider: text(data, 'provider'), repository: text(data, 'repository'), branch: text(data, 'branch'), path: text(data, 'path') };
  const here = `/projects/${enc(project)}/settings`;
  const built = repositoryBody(values);
  if (!built.body) return { errors: built.errors, values };
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/repository`, here, { method: 'PUT', body: built.body });
  if (res.status !== 200) return { errors: repositoryErrors(res.status, res.body), values };
  redirect(`${here}?repository=linked`);
}

/** Pulls the linked repository now instead of waiting for the next scheduled pull. */
export async function syncRepositoryNow(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const back = text(data, 'back') || `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/repository/sync`, back, { method: 'POST' });
  if (res.status !== 200) return { errors: repositoryErrors(res.status, res.body) };
  redirect(`${back}${back.includes('?') ? '&' : '?'}repository=synced`);
}

/** Stops taking flows from the Git host; the project reads its tests folder again. */
export async function unlinkRepository(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/repository`, here, { method: 'DELETE' });
  if (res.status !== 204) return { errors: repositoryErrors(res.status, res.body) };
  redirect(`${here}?repository=unlinked`);
}

/** Chooses the tests that run on pull requests into the linked branch (ADR 0032). */
export async function saveChecks(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/settings`;
  const form: ChecksForm = { paths: text(data, 'paths'), tags: text(data, 'tags'), excludeTags: text(data, 'excludeTags'), environment: text(data, 'environment'), failFast: data.get('failFast') === 'on', parallelFlows: text(data, 'parallelFlows') };
  const values = { paths: form.paths, tags: form.tags, excludeTags: form.excludeTags, environment: form.environment, failFast: form.failFast ? 'on' : '', parallelFlows: form.parallelFlows };
  const built = checksBody(form);
  if (!built.body) return { errors: built.errors, values };
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/repository/checks`, here, { method: 'PUT', body: built.body });
  if (res.status !== 200) return { errors: checksErrors(res.status, res.body), values };
  redirect(`${here}?repository=checks`);
}

/** Links a Jira project; the API checks the token, account, project and issue type with Jira first (ADR 0033). */
export async function linkJira(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/settings`;
  const form: JiraForm = { site: text(data, 'site'), projectKey: text(data, 'projectKey'), issueType: text(data, 'issueType'), email: text(data, 'email'), tokenSecret: text(data, 'tokenSecret'), labels: text(data, 'labels') };
  const values = { ...form };
  const built = jiraBody(form);
  if (!built.body) return { errors: built.errors, values };
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/jira`, here, { method: 'PUT', body: built.body });
  if (res.status !== 200) return { errors: jiraErrors(res.status, res.body), values };
  redirect(`${here}?jira=linked`);
}

/** Stops filing failed runs in Jira; issues already filed stay. */
/** Gives a person a role in the project, or changes it (build plan 23.2b); the API refuses roles above the caller's. */
export async function givePersonRole(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const values = { username: text(data, 'username'), role: text(data, 'role') };
  const checked = personBody(values.username, values.role);
  if ('errors' in checked) return { errors: checked.errors, values };
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/people/${enc(checked.username)}`, here, { method: 'PUT', body: { role: checked.role } });
  if (res.status !== 200) return { errors: personErrors(res.status, res.body), values };
  redirect(`${here}?people=given&person=${enc(checked.username)}&role=${checked.role}#people-h`);
}

/** Removes a person's role in the project, so their usual role applies there again. */
export async function removePersonRole(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const username = text(data, 'username');
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/people/${enc(username)}`, here, { method: 'DELETE' });
  if (res.status !== 204) return { errors: personErrors(res.status, res.body) };
  redirect(`${here}?people=removed&person=${enc(username)}#people-h`);
}

export async function unlinkJira(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/jira`, here, { method: 'DELETE' });
  if (res.status !== 204) return { errors: jiraErrors(res.status, res.body) };
  redirect(`${here}?jira=unlinked`);
}

/** Saves a project's notifications as a whole, or removes them when `body` is null; then shows the settings page. */
async function saveNotifications(project: string, body: NotificationsBody | null, event: string, form: 'channel' | 'rule', values?: Record<string, string>): Promise<FormState> {
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/notifications`, here, body ? { method: 'PUT', body } : { method: 'DELETE' });
  if (res.status !== (body ? 200 : 204) && !(body === null && res.status === 404)) return { errors: notificationErrors(res.status, res.body, form), ...(values ? { values } : {}) };
  redirect(`${here}?notifications=${event}#notifications-h`);
}

/** Adds a Slack or Teams channel (build plan 14.3); the API checks that its secret is set. */
export async function addNotificationChannel(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const form: ChannelForm = { name: text(data, 'name'), kind: text(data, 'kind'), secret: text(data, 'secret'), slackChannel: text(data, 'slackChannel') };
  const values = { ...form };
  const built = addChannel(await loadNotifications(project, `/projects/${enc(project)}/settings`), form);
  if (!built.body) return { errors: built.errors, values };
  return saveNotifications(project, built.body, 'channel-added', 'channel', values);
}

/** Removes a channel and the rules that post to it. */
export async function removeNotificationChannel(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const view = await loadNotifications(project, `/projects/${enc(project)}/settings`);
  if (!view) redirect(`/projects/${enc(project)}/settings?notifications=channel-removed#notifications-h`);
  return saveNotifications(project, removeChannel(view, text(data, 'channel')), 'channel-removed', 'channel');
}

/** Adds a rule: a channel, when it posts, and optionally which environments. */
export async function addNotificationRule(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const form: RuleForm = { channel: text(data, 'channel'), when: text(data, 'when'), environments: text(data, 'environments') };
  const values = { ...form };
  const built = addRule(await loadNotifications(project, `/projects/${enc(project)}/settings`), form);
  if (!built.body) return { errors: built.errors, values };
  return saveNotifications(project, built.body, 'rule-added', 'rule', values);
}

/** Removes one rule, by its place in the list. */
export async function removeNotificationRule(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const view = await loadNotifications(project, `/projects/${enc(project)}/settings`);
  const index = Number(text(data, 'index'));
  if (!view || !Number.isInteger(index)) redirect(`/projects/${enc(project)}/settings#notifications-h`);
  return saveNotifications(project, removeRule(view, index), 'rule-removed', 'rule');
}

/** Sends a test message to one channel now; Slack's or Teams' refusal comes back next to the button. */
export async function sendTestMessage(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const channel = text(data, 'channel');
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/notifications/test`, here, { method: 'POST', body: { channel } });
  if (res.status !== 200) return { errors: notificationErrors(res.status, res.body, 'test') };
  redirect(`${here}?notifications=tested&channel=${enc(channel)}#notifications-h`);
}

/** Turns pull request checks off. */
export async function turnOffChecks(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/settings`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/repository/checks`, here, { method: 'DELETE' });
  if (res.status !== 204) return { errors: checksErrors(res.status, res.body) };
  redirect(`${here}?repository=checks-off`);
}

export async function saveEnvironment(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const creating = text(data, 'mode') === 'new';
  let form: EnvironmentForm;
  try {
    form = JSON.parse(text(data, 'form')) as EnvironmentForm;
  } catch {
    return { errors: { fields: {}, general: ['The form could not be read. Reload the page and try again.'] } };
  }
  const values = { form: JSON.stringify(form) };
  const name = form.name.trim();
  const here = creating ? `/projects/${enc(project)}/environments/new` : `/projects/${enc(project)}/environments/${enc(name)}`;

  const built = environmentBody(form);
  if (creating && name === 'new') {
    built.errors.fields['name'] = 'The studio uses "new" for its own pages. Choose another name.';
  } else if (!ENVIRONMENT_NAME.test(name)) {
    built.errors.fields['name'] = 'Use letters, digits, dots, dashes and underscores, starting with a letter or digit, for example staging.';
  }
  if (!built.body || built.errors.fields['name']) return { errors: built.errors, values };

  const path = `/v1/projects/${enc(project)}/environments/${enc(name)}`;
  if (creating) {
    // PUT creates or replaces; a new environment must not replace one that exists.
    const existing = await callApi<unknown>(path, here);
    if (existing.status === 200) {
      const errors = noErrors();
      errors.fields['name'] = `This project already has an environment called ${name}. Choose another name, or open ${name} to change it.`;
      return { errors, values };
    }
  }
  const res = await callApi<unknown>(path, here, { method: 'PUT', body: built.body });
  if (res.status !== 200 && res.status !== 201) return { errors: errorsFromApi(res.status, res.body, form), values };
  redirect(`/projects/${enc(project)}/environments/${enc(name)}?saved=${res.status === 201 ? 'created' : 'updated'}`);
}

export async function deleteEnvironment(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const name = text(data, 'name');
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/environments/${enc(name)}`, `/projects/${enc(project)}/environments/${enc(name)}`, { method: 'DELETE' });
  if (res.status !== 204) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`/projects/${enc(project)}/environments?deleted=${enc(name)}`);
}

/** Creates a data set, or replaces all of its rows (build plan 11.5). */
export async function saveDataSet(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const creating = text(data, 'mode') === 'new';
  const form = { name: text(data, 'name'), format: text(data, 'format'), content: text(data, 'content') };
  const values = { ...form };
  const name = form.name.trim();
  const here = creating ? `/projects/${enc(project)}/data/new` : `/projects/${enc(project)}/data/${enc(name)}`;
  const built = dataSetBody(form, creating);
  if (!built.body) return { errors: built.errors, values };
  const path = `/v1/projects/${enc(project)}/data-sets/${enc(name)}`;
  if (creating) {
    // PUT creates or replaces; a new data set must not replace one that exists.
    const existing = await callApi<unknown>(path, here);
    if (existing.status === 200) {
      const errors = noErrors();
      errors.fields['name'] = `This project already has a data set called ${name}. Choose another name, or open ${name} to change its rows.`;
      return { errors, values };
    }
  }
  const res = await callApi<unknown>(path, here, { method: 'PUT', body: built.body });
  if (res.status !== 200 && res.status !== 201) {
    const errors = errorsFromApi(res.status, res.body);
    // The API's issues name rows and cells ("rows.2.pin"), which belong next to the rows box.
    for (const [field, message] of Object.entries(errors.fields)) {
      if (field !== 'name' && field !== 'format' && field !== 'content') {
        errors.fields['content'] = errors.fields['content'] ? `${errors.fields['content']} ${message}` : message;
        delete errors.fields[field];
      }
    }
    return { errors, values };
  }
  redirect(`/projects/${enc(project)}/data/${enc(name)}?saved=${res.status === 201 ? 'created' : 'updated'}`);
}

export async function deleteDataSet(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const name = text(data, 'name');
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/data-sets/${enc(name)}`, `/projects/${enc(project)}/data/${enc(name)}`, { method: 'DELETE' });
  if (res.status !== 204) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`/projects/${enc(project)}/data?deleted=${enc(name)}`);
}

/** Releases a pool lease by hand, for a row a stuck run still holds. */
export async function releaseLease(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const name = text(data, 'name');
  const here = `/projects/${enc(project)}/data/${enc(name)}`;
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/data-sets/${enc(name)}/leases/${enc(text(data, 'lease'))}`, here, { method: 'DELETE' });
  if (res.status !== 204) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`${here}?released=${enc(text(data, 'row'))}`);
}

export async function startRun(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const back = text(data, 'back') || `/projects/${enc(project)}/tests`;
  const built = startRunBody({
    environment: text(data, 'environment'),
    paths: data.getAll('path').map(String),
    tags: data.getAll('tag').map(String),
    failFast: data.get('failFast') === 'on',
    parallelFlows: text(data, 'parallelFlows'),
    heal: text(data, 'heal'),
  });
  if (!built.body) {
    const errors = noErrors();
    errors.fields[built.field ?? 'environment'] = built.problem ?? 'Choose the environment to run against.';
    return { errors };
  }
  const res = await callApi<{ id?: string }>(`/v1/projects/${enc(project)}/runs`, back, { method: 'POST', body: built.body });
  if (res.status !== 202 && res.status !== 200) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`/projects/${enc(project)}/runs/${enc(String(res.body.id))}`);
}

/** Starts a run again with the same tests, environment, options and seed, so generated values repeat (build plan 11.5b). */
export async function rerunRun(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const runId = text(data, 'runId');
  const here = `/projects/${enc(project)}/runs/${enc(runId)}`;
  const run = await callApi<RunDetail>(`/v1/runs/${enc(runId)}`, here);
  if (run.status !== 200) return { errors: errorsFromApi(run.status, run.body) };
  const res = await callApi<{ id?: string }>(`/v1/projects/${enc(project)}/runs`, here, { method: 'POST', body: rerunBody(run.body) });
  if (res.status !== 202 && res.status !== 200) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`/projects/${enc(project)}/runs/${enc(String(res.body.id))}?rerunOf=${enc(runId)}`);
}

export async function cancelRun(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const runId = text(data, 'runId');
  const here = `/projects/${enc(project)}/runs/${enc(runId)}`;
  const res = await callApi<unknown>(`/v1/runs/${enc(runId)}/cancel`, here, { method: 'POST' });
  if (res.status !== 202) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`${here}?cancelled=1`);
}

/** One step's result from the AI Author, as POST /v1/projects/:p/flows/author returns it. */
export interface AuthorStepResult {
  id: string;
  status: 'compiled' | 'needs_info' | 'failed';
  yaml?: string;
  questions: string[];
  notes: string;
  confidence?: number;
  model?: string;
  errors: string[];
  warnings: string[];
  /** When exploring: which page a web step was written against, or why it had none. */
  grounding?: string;
}

export type AuthorAnswer = { ok: true; source: string; changed: boolean; model: string; results: AuthorStepResult[] } | { ok: false; problem: string };

/** Asks the Author to write one step of the draft (one at a time, so each answer comes back within minutes). */
export async function authorStep(input: AuthorRequest & { project: string }): Promise<AuthorAnswer> {
  const body = authorBody(input);
  const res = await callApi<{ source: string; changed: boolean; model: string; results: AuthorStepResult[]; error?: { message: string } }>(
    `/v1/projects/${enc(input.project)}/flows/author`,
    `/projects/${enc(input.project)}/editor`,
    { method: 'POST', body },
  );
  if (res.status !== 200) return { ok: false, problem: res.body.error?.message ?? `The Author could not be reached (HTTP ${res.status}).` };
  return { ok: true, source: res.body.source, changed: res.body.changed, model: res.body.model, results: res.body.results };
}

export type SaveAnswer =
  | { ok: true; file: string; hash: string; content: string; created: boolean; pullRequest?: PullRequestRef & { opened: boolean; labels: string[] } }
  | { ok: false; problem: string; issues?: { field: string; message: string; line: number | null }[]; conflict?: boolean };

/**
 * Saves the draft to its flow file; `hash` is the version that was loaded (null for a new file). For a project linked
 * to GitHub the API commits it to the person's branch with a pull request instead; `ai` names the steps the AI
 * Author wrote, so the pull request is labelled (ADR 0031).
 */
export async function saveFlow(input: { project: string; file: string; content: string; hash: string | null; ai?: { model: string; steps: string[] } }): Promise<SaveAnswer> {
  const res = await callApi<{
    file: string;
    hash: string;
    content: string;
    pullRequest?: PullRequestRef & { opened: boolean; labels: string[] };
    error?: { code: string; message: string; details?: { issues?: { field: string; message: string; line: number | null }[] } };
  }>(`/v1/projects/${enc(input.project)}/flows/source`, `/projects/${enc(input.project)}/editor`, {
    method: 'PUT',
    body: { file: input.file, content: input.content, hash: input.hash, ...(input.ai ? { ai: input.ai } : {}) },
  });
  if (res.status === 200 || res.status === 201) {
    return {
      ok: true,
      file: res.body.file,
      hash: res.body.hash,
      content: res.body.content,
      created: res.status === 201,
      ...(res.body.pullRequest ? { pullRequest: res.body.pullRequest } : {}),
    };
  }
  return {
    ok: false,
    problem: res.body.error?.message ?? `The test could not be saved (HTTP ${res.status}).`,
    ...(res.body.error?.details?.issues ? { issues: res.body.error.details.issues } : {}),
    ...(res.body.error?.code === 'flow_changed' || res.body.error?.code === 'flow_exists' ? { conflict: true } : {}),
  };
}

/**
 * New test from a template (build plan 13.3, ADR 0050): the API fills in the template, then the flow is saved like
 * any new test, so a project linked to GitHub gets a pull request. The test opens afterwards; for a linked project,
 * the editor with the pull request's version.
 */
export async function makeFromTemplate(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const name = text(data, 'template');
  const here = `/projects/${enc(project)}/templates/${enc(name)}`;
  const values: Record<string, string> = {};
  for (const [k, v] of data.entries()) if ((k.startsWith('v.') || k === 'file') && typeof v === 'string') values[k] = v;
  const placed = templateFile(text(data, 'file'));
  if ('problem' in placed) {
    const errors = noErrors();
    errors.fields['file'] = placed.problem;
    return { errors, values };
  }
  const made = await callApi<{ content: string }>(`/v1/projects/${enc(project)}/templates/${enc(name)}/flow`, here, {
    method: 'POST',
    body: { values: templateValuesFrom(data.entries()) },
  });
  if (made.status !== 200) return { errors: templateErrors(made.status, made.body), values };
  const saved = await saveFlow({ project, file: placed.file, content: made.body.content, hash: null });
  if (!saved.ok) {
    const errors = noErrors();
    if (saved.conflict) errors.fields['file'] = `${placed.file} already exists. Choose another file name.`;
    else errors.general.push(saved.problem, ...(saved.issues ?? []).map((i) => `${i.line ? `Line ${i.line}: ` : ''}${i.message}`));
    return { errors, values };
  }
  if (saved.pullRequest) redirect(`/projects/${enc(project)}/editor?file=${enc(saved.file)}`);
  redirect(`${flowHref(project, saved.file)}?made=${enc(name)}`);
}

/**
 * Accepts a proposed fix (build plan 12.4c): the API changes that target in the flow file, or opens a pull request
 * for a linked project. A fix that no longer fits the file comes back as a problem, and the queue shows it stale.
 */
export async function acceptFix(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/fixes`;
  const res = await callApi<AcceptedFix>(`/v1/projects/${enc(project)}/heal-proposals/${enc(text(data, 'proposal'))}/accept`, here, { method: 'POST' });
  if (res.status !== 200) {
    revalidatePath(here);
    return { errors: errorsFromApi(res.status, res.body) };
  }
  redirect(`${here}?${acceptedQuery(res.body)}`);
}

/** Rejects a proposed fix: it is not proposed again, and heal: use does not use it. */
export async function rejectFix(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/fixes`;
  const id = text(data, 'proposal');
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/heal-proposals/${enc(id)}/reject`, here, { method: 'POST' });
  if (res.status !== 200) {
    revalidatePath(here);
    return { errors: errorsFromApi(res.status, res.body) };
  }
  redirect(`${here}?rejected=${enc(id)}`);
}

/** Approves a screenshot review: its screenshot becomes the baseline later runs compare with (build plan 16.1c). */
export async function approveScreenshot(_prev: FormState, data: FormData): Promise<FormState> {
  return decideScreenshot(data, 'approve');
}

/** Dismisses a screenshot review: the baseline stays, and a later run that still differs opens it again. */
export async function dismissScreenshot(_prev: FormState, data: FormData): Promise<FormState> {
  return decideScreenshot(data, 'dismiss');
}

async function decideScreenshot(data: FormData, decision: 'approve' | 'dismiss'): Promise<FormState> {
  const project = text(data, 'project');
  const here = `/projects/${enc(project)}/screenshots`;
  const id = text(data, 'review');
  const res = await callApi<unknown>(`/v1/projects/${enc(project)}/screenshot-reviews/${enc(id)}/${decision}`, here, { method: 'POST' });
  if (res.status !== 200) {
    revalidatePath(here);
    return { errors: errorsFromApi(res.status, res.body) };
  }
  redirect(`${here}?${decision === 'approve' ? 'approved' : 'dismissed'}=${enc(id)}`);
}

/** Starts a recording in the API's browser and opens its page (build plan 17.2b, ADR 0060). */
export async function startRecording(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const environment = text(data, 'environment');
  const url = text(data, 'url').trim();
  const values = { environment, url };
  if (!environment) return { errors: { fields: {}, general: ['Choose the environment whose site to record on.'] }, values };
  const res = await callApi<{ id: string }>(`/v1/projects/${enc(project)}/recordings`, `/projects/${enc(project)}/record`, {
    method: 'POST',
    body: { environment, ...(url ? { url } : {}) },
  });
  if (res.status !== 201) return { errors: errorsFromApi(res.status, res.body), values };
  redirect(`/projects/${enc(project)}/record/${enc(res.body.id)}`);
}

export type RecordingAnswer = { ok: true } | { ok: false; problem: string; gone?: boolean };

/** Sends clicks, typing, keys or scrolling to a recording, in order. */
export async function sendRecordingInput(project: string, recording: string, inputs: RecordingInput[]): Promise<RecordingAnswer> {
  for (const input of inputs) {
    const res = await callApi<{ error?: { message?: string } }>(`/v1/projects/${enc(project)}/recordings/${enc(recording)}/input`, `/projects/${enc(project)}/record/${enc(recording)}`, {
      method: 'POST',
      body: input,
    });
    if (res.status !== 204) return { ok: false, problem: res.body?.error?.message ?? `The recording browser did not take that (HTTP ${res.status}).`, ...(res.status === 404 ? { gone: true } : {}) };
  }
  return { ok: true };
}

/** What has been recorded so far, as YAML lines. */
export async function readRecording(project: string, recording: string): Promise<{ lines: string[]; secrets: string[] } | undefined> {
  const res = await callApi<{ lines: string[]; secrets: string[] }>(`/v1/projects/${enc(project)}/recordings/${enc(recording)}`, `/projects/${enc(project)}/record/${enc(recording)}`);
  return res.status === 200 ? { lines: res.body.lines, secrets: res.body.secrets } : undefined;
}

/** Finishes a recording into a test file and saves it like an edit; then the test opens. */
export async function finishRecording(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const recording = text(data, 'recording');
  const step = text(data, 'step').trim();
  const values = { file: text(data, 'file'), step };
  const named = recordingFile(values.file);
  if ('problem' in named) return { errors: { fields: { file: named.problem }, general: [] }, values };
  const here = `/projects/${enc(project)}/record/${enc(recording)}`;
  // An existing test continues from the version the editors would show: for a project linked to GitHub, the
  // person's open pull request when they have one (ADR 0031). A missing file becomes a new test.
  const current = await callApi<{ content: string }>(`/v1/projects/${enc(project)}/flows/source?file=${enc(named.file)}&version=mine`, here);
  const base = current.status === 200 ? current.body.content : undefined;
  const res = await callApi<{ file: string; content: string; hash: string | null; secrets: string[] }>(`/v1/projects/${enc(project)}/recordings/${enc(recording)}/finish`, here, {
    method: 'POST',
    body: { file: named.file, ...(step ? { step } : {}), ...(base !== undefined ? { base } : {}) },
  });
  if (res.status !== 200) return { errors: errorsFromApi(res.status, res.body), values };
  const saved = await saveFlow({ project, file: res.body.file, content: res.body.content, hash: res.body.hash });
  if (!saved.ok) return { errors: { fields: {}, general: [`The recording finished, but saving ${res.body.file} failed: ${saved.problem}`] }, values };
  const secrets = res.body.secrets.length ? `&secrets=${enc(res.body.secrets.join(','))}` : '';
  redirect(`${flowHref(project, saved.file)}?recorded=1${secrets}`);
}

/** Closes a recording without keeping anything. */
export async function discardRecording(data: FormData): Promise<void> {
  const project = text(data, 'project');
  const recording = text(data, 'recording');
  await callApi(`/v1/projects/${enc(project)}/recordings/${enc(recording)}`, `/projects/${enc(project)}/tests`, { method: 'DELETE' });
  redirect(`/projects/${enc(project)}/tests`);
}
