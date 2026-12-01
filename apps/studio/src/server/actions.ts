'use server';
/**
 * Form actions for projects and environments (build plan slice 4.2). Each calls the API as the signed-in person;
 * the API checks their role again. Problems go back to the form, next to the field they are about.
 */
import { redirect } from 'next/navigation';
import { environmentBody, errorsFromApi, noErrors, type EnvironmentForm, type FormState } from '../lib/forms';
import { startRunBody } from '../lib/runs';
import { callApi } from './studio';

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
  redirect(`/projects/${enc(project)}?deleted=${enc(name)}`);
}

export async function startRun(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const back = text(data, 'back') || `/projects/${enc(project)}/tests`;
  const built = startRunBody({
    environment: text(data, 'environment'),
    paths: data.getAll('path').map(String),
    tags: data.getAll('tag').map(String),
    failFast: data.get('failFast') === 'on',
  });
  if (!built.body) {
    const errors = noErrors();
    errors.fields['environment'] = built.problem ?? 'Choose the environment to run against.';
    return { errors };
  }
  const res = await callApi<{ id?: string }>(`/v1/projects/${enc(project)}/runs`, back, { method: 'POST', body: built.body });
  if (res.status !== 202 && res.status !== 200) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`/projects/${enc(project)}/runs/${enc(String(res.body.id))}`);
}

export async function cancelRun(_prev: FormState, data: FormData): Promise<FormState> {
  const project = text(data, 'project');
  const runId = text(data, 'runId');
  const here = `/projects/${enc(project)}/runs/${enc(runId)}`;
  const res = await callApi<unknown>(`/v1/runs/${enc(runId)}/cancel`, here, { method: 'POST' });
  if (res.status !== 202) return { errors: errorsFromApi(res.status, res.body) };
  redirect(`${here}?cancelled=1`);
}
