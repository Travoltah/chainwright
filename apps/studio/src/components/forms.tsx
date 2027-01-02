'use client';
/**
 * Project and environment forms. They keep what the person typed when the API refuses it, and show each problem
 * next to its field (build plan slice 4.2).
 */
import { useActionState, useState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { secretField, settingField, slugify, type EnvironmentForm, type FormErrors, type FormState, type SettingRow } from '../lib/forms';
import type { ChecksForm as ChecksValues } from '../lib/repository';
import type { JiraForm as JiraValues } from '../lib/jira';
import { KIND_CHOICES, WHEN_CHOICES, type NotificationChannel } from '../lib/notifications';
import { PARALLEL_CHOICES } from '../lib/runs';
import { roleName, type Role } from '../lib/access';
import { ROLE_HINTS } from '../lib/people';
import type { DataSetForm as DataSetValues } from '../lib/data-sets';
import { givePersonRole, removePersonRole, addNotificationChannel, addNotificationRule, removeNotificationChannel, removeNotificationRule, sendTestMessage, createProject, deleteDataSet, deleteEnvironment, deleteProject, releaseLease, saveDataSet, linkJira, linkRepository, saveChecks, saveEnvironment, syncRepositoryNow, turnOffChecks, unlinkJira, unlinkRepository, updateProject } from '../server/actions';

const initial: FormState = {};

export function Submit({ children, className = 'btn primary', busy }: { children: ReactNode; className?: string; busy: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending}>
      {pending ? busy : children}
    </button>
  );
}

/** Problems that belong to no single field, at the top of the form. */
export function Problems({ errors }: { errors?: FormErrors }) {
  if (!errors) return null;
  const count = errors.general.length + Object.keys(errors.fields).length;
  if (count === 0) return null;
  return (
    <div className="problem" role="alert">
      <b>{count === 1 ? 'There is a problem to fix.' : `There are ${count} problems to fix.`}</b>
      {errors.general.length > 0 ? (
        <ul>
          {errors.general.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      ) : (
        <p className="hint">Each one is shown next to its field below.</p>
      )}
    </div>
  );
}

export function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {error ? (
        <span className="err" id={`${id}-err`}>
          {error}
        </span>
      ) : hint ? (
        <span className="hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

/** The id of the message under a field: its error, or else its hint when it has one. */
export const describedBy = (id: string, error?: string, hasHint = false) => (error ? `${id}-err` : hasHint ? `${id}-hint` : undefined);

export function NewProjectForm() {
  const [state, action] = useActionState(createProject, initial);
  const [name, setName] = useState(state.values?.['name'] ?? '');
  const [slug, setSlug] = useState(state.values?.['slug'] ?? '');
  const [slugEdited, setSlugEdited] = useState(false);
  const [flows, setFlows] = useState(state.values?.['flowsPath'] ?? '');
  const [flowsEdited, setFlowsEdited] = useState(false);
  const f = state.errors?.fields ?? {};
  const shownSlug = slugEdited ? slug : slugify(name);
  const shownFlows = flowsEdited ? flows : shownSlug ? `flows/${shownSlug}` : '';
  const slugHint = 'Short name used in addresses and the API. Lowercase letters, digits and dashes. It cannot change later.';
  const flowsHint = 'The folder with this project\'s test files, inside the flows folder the API reads.';
  return (
    <form action={action} className="card" noValidate>
      <Problems errors={state.errors} />
      <Field id="name" label="Name" hint="For example Payments or Agent network." error={f['name']}>
        <input id="name" name="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" required aria-invalid={Boolean(f['name'])} aria-describedby={describedBy('name', f['name'], true)} />
      </Field>
      <Field id="slug" label="Slug" hint={slugHint} error={f['slug']}>
        <input
          id="slug"
          name="slug"
          value={shownSlug}
          onChange={(e) => {
            setSlugEdited(true);
            setSlug(e.target.value);
          }}
          className="mono"
          autoComplete="off"
          required
          aria-invalid={Boolean(f['slug'])}
          aria-describedby={describedBy('slug', f['slug'], true)}
        />
      </Field>
      <Field id="flowsPath" label="Tests folder" hint={flowsHint} error={f['flowsPath']}>
        <input
          id="flowsPath"
          name="flowsPath"
          value={shownFlows}
          onChange={(e) => {
            setFlowsEdited(true);
            setFlows(e.target.value);
          }}
          className="mono"
          autoComplete="off"
          required
          aria-invalid={Boolean(f['flowsPath'])}
          aria-describedby={describedBy('flowsPath', f['flowsPath'], true)}
        />
      </Field>
      <div className="actions">
        <Submit busy="Creating…">Create project</Submit>
        <a className="btn" href="/">
          Cancel
        </a>
      </div>
    </form>
  );
}

export function ProjectSettingsForm({ project, name, flowsPath, linked = false }: { project: string; name: string; flowsPath: string; linked?: boolean }) {
  const [state, action] = useActionState(updateProject, initial);
  const f = state.errors?.fields ?? {};
  return (
    <form action={action} className="card" noValidate>
      <h2>Details</h2>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <Field id="name" label="Name" error={f['name']}>
        <input id="name" name="name" defaultValue={state.values?.['name'] ?? name} required aria-invalid={Boolean(f['name'])} aria-describedby={describedBy('name', f['name'])} />
      </Field>
      <Field
        id="flowsPath"
        label="Tests folder"
        hint={linked ? 'Used again if you unlink the repository below.' : "The folder with this project's test files, inside the flows folder the API reads."}
        error={f['flowsPath']}
      >
        <input id="flowsPath" name="flowsPath" className="mono" defaultValue={state.values?.['flowsPath'] ?? flowsPath} required aria-invalid={Boolean(f['flowsPath'])} aria-describedby={describedBy('flowsPath', f['flowsPath'], true)} />
      </Field>
      <div className="actions">
        <Submit busy="Saving…">Save changes</Submit>
      </div>
    </form>
  );
}

/** Link the project to a GitHub, GitLab or Bitbucket repository, or change which one, which branch or which folder. */
export function RepositoryForm({ project, current }: { project: string; current?: { provider: string; repository: string; branch: string; path: string } }) {
  const [state, action] = useActionState(linkRepository, initial);
  const f = state.errors?.fields ?? {};
  const v = (name: 'provider' | 'repository' | 'branch' | 'path') => state.values?.[name] ?? current?.[name] ?? '';
  const provider = v('provider') || 'github';
  return (
    <form action={action} noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <Field id="provider" label="Git host" hint="Where the repository is. The host must be set up on the server first (see the GitHub, GitLab or Bitbucket guide in the docs)." error={f['provider']}>
        {/* Keyed by its value: after a refused save, React resets the form, and a select keeps its first default otherwise. */}
        <select key={`provider:${provider}`} id="provider" name="provider" defaultValue={provider} aria-invalid={Boolean(f['provider'])} aria-describedby={describedBy('provider', f['provider'], true)}>
          <option value="github">GitHub</option>
          <option value="gitlab">GitLab</option>
          <option value="bitbucket">Bitbucket</option>
        </select>
      </Field>
      <Field id="repository" label="Repository" hint="owner/name, for example acme/payments-tests (on GitLab the group can have subgroups, acme/qa/payments-tests), or paste its address." error={f['repository']}>
        <input id="repository" name="repository" className="mono" autoComplete="off" defaultValue={v('repository')} placeholder="acme/payments-tests" aria-invalid={Boolean(f['repository'])} aria-describedby={describedBy('repository', f['repository'], true)} />
      </Field>
      <Field id="branch" label="Branch" hint="Leave empty for the repository's default branch." error={f['branch']}>
        <input id="branch" name="branch" className="mono" autoComplete="off" defaultValue={v('branch')} placeholder="main" aria-invalid={Boolean(f['branch'])} aria-describedby={describedBy('branch', f['branch'], true)} />
      </Field>
      <Field id="path" label="Tests folder in the repository" hint="For example flows. Leave empty to read the whole repository." error={f['path']}>
        <input id="path" name="path" className="mono" autoComplete="off" defaultValue={v('path')} placeholder="flows" aria-invalid={Boolean(f['path'])} aria-describedby={describedBy('path', f['path'], true)} />
      </Field>
      <div className="actions">
        <Submit busy="Pulling the repository…">{current ? 'Save the link' : 'Link repository'}</Submit>
      </div>
    </form>
  );
}

/** Pull the linked repository now. `back` is the page to return to. */
export function SyncRepositoryForm({ project, back }: { project: string; back: string }) {
  const [state, action] = useActionState(syncRepositoryNow, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="back" value={back} />
      <Submit className="btn" busy="Pulling…">
        Pull now
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

/** Choose the tests and environment that run on pull requests into the linked branch (ADR 0032). `request` is the host's word for one. */
export function ChecksForm({ project, branch, environments, current, on, request = 'pull request' }: { project: string; branch: string; environments: string[]; current: ChecksValues; on: boolean; request?: string }) {
  const [state, action] = useActionState(saveChecks, initial);
  const f = state.errors?.fields ?? {};
  const v = (name: 'paths' | 'tags' | 'excludeTags' | 'environment') => state.values?.[name] ?? current[name];
  const failFast = state.values ? state.values['failFast'] === 'on' : current.failFast;
  const parallelFlows = state.values?.['parallelFlows'] ?? current.parallelFlows;
  return (
    <form action={action} noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <Field id="checks-paths" label="Folders or files to run" hint="One per line, inside the tests folder, for example smoke. Leave empty to run every test." error={f['paths']}>
        <textarea id="checks-paths" name="paths" className="mono" rows={3} defaultValue={v('paths')} placeholder="smoke" aria-invalid={Boolean(f['paths'])} aria-describedby={describedBy('checks-paths', f['paths'], true)} />
      </Field>
      <Field id="checks-tags" label="Only tests tagged" hint="Separate tags with commas; a test needs all of them. Leave empty for any tags." error={f['tags']}>
        <input id="checks-tags" name="tags" className="mono" autoComplete="off" defaultValue={v('tags')} aria-invalid={Boolean(f['tags'])} aria-describedby={describedBy('checks-tags', f['tags'], true)} />
      </Field>
      <Field id="checks-exclude" label="Leave out tests tagged" hint="Separate tags with commas." error={f['excludeTags']}>
        <input id="checks-exclude" name="excludeTags" className="mono" autoComplete="off" defaultValue={v('excludeTags')} aria-invalid={Boolean(f['excludeTags'])} aria-describedby={describedBy('checks-exclude', f['excludeTags'], true)} />
      </Field>
      <Field id="checks-env" label="Environment" hint="The tests run with this environment and its secrets." error={f['environment']}>
        {/* Keyed by its value: after a refused save, React resets the form, and a select keeps its first default otherwise. */}
        <select key={`env:${v('environment')}`} id="checks-env" name="environment" defaultValue={v('environment')} aria-invalid={Boolean(f['environment'])} aria-describedby={describedBy('checks-env', f['environment'], true)}>
          <option value="">No environment</option>
          {environments.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
      </Field>
      <Field id="checks-pflows" label="Tests at the same time" hint="Run several tests together only when they do not share accounts or other test data." error={f['parallelFlows']}>
        <select key={`pf:${parallelFlows}`} id="checks-pflows" name="parallelFlows" defaultValue={parallelFlows} aria-invalid={Boolean(f['parallelFlows'])} aria-describedby={describedBy('checks-pflows', f['parallelFlows'], true)}>
          {PARALLEL_CHOICES.map((n) => (
            <option key={n} value={String(n)}>
              {n === 1 ? '1 (one after another)' : n}
            </option>
          ))}
        </select>
      </Field>
      <label className="check">
        <input key={`ff:${failFast}`} type="checkbox" name="failFast" defaultChecked={failFast} /> Stop at the first failing test
      </label>
      <div className="actions">
        <Submit busy="Checking the tests…">{on ? 'Save the checks' : `Run these tests on ${request}s into ${branch}`}</Submit>
      </div>
    </form>
  );
}

export function TurnOffChecksForm({ project, request = 'pull request' }: { project: string; request?: string }) {
  const [state, action] = useActionState(turnOffChecks, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <Submit className="btn" busy="Turning off…">
        Turn {request} checks off
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

/** Link a Jira project, so failing tests of failed runs are filed there (ADR 0033). */
export function JiraForm({ project, current, linked }: { project: string; current: JiraValues; linked: boolean }) {
  const [state, action] = useActionState(linkJira, initial);
  const f = state.errors?.fields ?? {};
  const v = (name: keyof JiraValues) => state.values?.[name] ?? current[name];
  const input = (id: string, name: keyof JiraValues, label: string, hint: string, placeholder: string, mono = true) => (
    <Field id={id} label={label} hint={hint} error={f[name]}>
      <input id={id} name={name} className={mono ? 'mono' : undefined} autoComplete="off" defaultValue={v(name)} placeholder={placeholder} aria-invalid={Boolean(f[name])} aria-describedby={describedBy(id, f[name], true)} />
    </Field>
  );
  return (
    <form action={action} noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      {input('jira-site', 'site', 'Jira site', 'Your Jira Cloud address, for example acme.atlassian.net.', 'acme.atlassian.net')}
      {input('jira-key', 'projectKey', 'Project key', 'The letters before the issue numbers, such as PAY in PAY-12.', 'PAY')}
      {input('jira-type', 'issueType', 'Issue type', 'The type new issues get, usually Bug.', 'Bug', false)}
      {input('jira-email', 'email', 'Account email', 'The Jira account that files the issues; the API token below belongs to it.', 'qa-bot@acme.example', false)}
      {input('jira-secret', 'tokenSecret', 'API token secret', "The name of the secret that holds the account's API token on the server (see the Jira guide). The token itself is never typed here.", 'jira_api_token')}
      {input('jira-labels', 'labels', 'Labels', 'Added to every issue, separated by commas. Optional.', 'regression')}
      <div className="actions">
        <Submit busy="Checking with Jira…">{linked ? 'Save the Jira link' : 'Link Jira'}</Submit>
      </div>
    </form>
  );
}

/** Gives a person a role in this project, or changes it (build plan 23.2b). `roles` are the ones the caller may give. */
export function PersonRoleForm({ project, roles }: { project: string; roles: Role[] }) {
  const [state, action] = useActionState(givePersonRole, initial);
  const f = state.errors?.fields ?? {};
  return (
    <form action={action} noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <Field id="pp-username" label="Username" hint="As Keycloak shows it. They need not have signed in yet." error={f['username']}>
        <input id="pp-username" name="username" className="mono" autoComplete="off" defaultValue={state.values?.['username'] ?? ''} placeholder="alice" aria-invalid={Boolean(f['username'])} aria-describedby={describedBy('pp-username', f['username'], true)} />
      </Field>
      <Field id="pp-role" label="Role in this project" error={f['role']}>
        <select id="pp-role" name="role" defaultValue={state.values?.['role'] ?? 'viewer'} aria-invalid={Boolean(f['role'])} aria-describedby={describedBy('pp-role', f['role'])}>
          {roles.map((r) => (
            <option key={r} value={r}>
              {roleName(r)}: {ROLE_HINTS[r]}
            </option>
          ))}
        </select>
      </Field>
      <Submit busy="Saving…">Give the role</Submit>
    </form>
  );
}

export function RemovePersonForm({ project, username }: { project: string; username: string }) {
  const [state, action] = useActionState(removePersonRole, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="username" value={username} />
      <Submit className="btn danger" busy="Removing…">
        Remove
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

export function UnlinkJiraForm({ project }: { project: string }) {
  const [state, action] = useActionState(unlinkJira, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <Submit className="btn" busy="Unlinking…">
        Stop filing in Jira
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

/** Adds a Slack or Teams channel (build plan 14.3). The fields change with the kind; the secret is only named. */
export function NotificationChannelForm({ project }: { project: string }) {
  const [state, action] = useActionState(addNotificationChannel, initial);
  const f = state.errors?.fields ?? {};
  const [kind, setKind] = useState(state.values?.['kind'] ?? 'slack-webhook');
  const defaultSecret = KIND_CHOICES.find((k) => k.value === kind)?.secret ?? '';
  return (
    <form action={action} noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <Field id="nc-name" label="Name" hint="What rules call the channel, such as payments-alerts." error={f['name']}>
        <input id="nc-name" name="name" className="mono" autoComplete="off" defaultValue={state.values?.['name'] ?? ''} placeholder="payments-alerts" aria-invalid={Boolean(f['name'])} aria-describedby={describedBy('nc-name', f['name'], true)} />
      </Field>
      <Field id="nc-kind" label="Where" error={f['kind']}>
        <select id="nc-kind" name="kind" value={kind} onChange={(e) => setKind(e.target.value)} aria-invalid={Boolean(f['kind'])}>
          {KIND_CHOICES.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </select>
      </Field>
      <Field
        id="nc-secret"
        label="Secret"
        hint={`The name of the secret on the server that holds the ${kind === 'slack-bot' ? 'bot token' : "webhook's URL"} (see the notifications guide). Leave empty for ${defaultSecret}.`}
        error={f['secret']}
      >
        <input id="nc-secret" name="secret" className="mono" autoComplete="off" defaultValue={state.values?.['secret'] ?? ''} placeholder={defaultSecret} aria-invalid={Boolean(f['secret'])} aria-describedby={describedBy('nc-secret', f['secret'], true)} />
      </Field>
      {kind === 'slack-bot' ? (
        <Field id="nc-channel" label="Slack channel" hint="The channel the bot posts to; invite the app there with /invite." error={f['slackChannel']}>
          <input id="nc-channel" name="slackChannel" className="mono" autoComplete="off" defaultValue={state.values?.['slackChannel'] ?? ''} placeholder="#payments-alerts" aria-invalid={Boolean(f['slackChannel'])} aria-describedby={describedBy('nc-channel', f['slackChannel'], true)} />
        </Field>
      ) : null}
      <div className="actions">
        <Submit busy="Adding…">Add the channel</Submit>
      </div>
    </form>
  );
}

/** Adds a rule: which channel hears about which runs. */
export function NotificationRuleForm({ project, channels, environments }: { project: string; channels: NotificationChannel[]; environments: string[] }) {
  const [state, action] = useActionState(addNotificationRule, initial);
  const f = state.errors?.fields ?? {};
  return (
    <form action={action} noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <Field id="nr-channel" label="Channel" error={f['channel']}>
        <select id="nr-channel" name="channel" defaultValue={state.values?.['channel'] ?? channels[0]?.name} aria-invalid={Boolean(f['channel'])}>
          {channels.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
      </Field>
      <Field id="nr-when" label="When" error={f['when']}>
        <select id="nr-when" name="when" defaultValue={state.values?.['when'] ?? 'failure'} aria-invalid={Boolean(f['when'])}>
          {WHEN_CHOICES.map((w) => (
            <option key={w.value} value={w.value}>
              {w.label}
            </option>
          ))}
        </select>
      </Field>
      <Field
        id="nr-envs"
        label="Environments"
        hint={`Only runs in these environments, separated by commas. Leave empty for every run.${environments.length > 0 ? ` This project has: ${environments.join(', ')}.` : ''}`}
        error={f['environments']}
      >
        <input id="nr-envs" name="environments" className="mono" autoComplete="off" defaultValue={state.values?.['environments'] ?? ''} placeholder="production" aria-invalid={Boolean(f['environments'])} aria-describedby={describedBy('nr-envs', f['environments'], true)} />
      </Field>
      <div className="actions">
        <Submit busy="Adding…">Add the rule</Submit>
      </div>
    </form>
  );
}

/** "Send a test message" for one channel; a refusal shows next to the button. */
export function TestMessageForm({ project, channel }: { project: string; channel: string }) {
  const [state, action] = useActionState(sendTestMessage, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="channel" value={channel} />
      <Submit className="btn" busy="Sending…">
        Send a test message
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

export function RemoveChannelForm({ project, channel }: { project: string; channel: string }) {
  const [state, action] = useActionState(removeNotificationChannel, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="channel" value={channel} />
      <Submit className="btn danger" busy="Removing…">
        Remove
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

export function RemoveRuleForm({ project, index }: { project: string; index: number }) {
  const [state, action] = useActionState(removeNotificationRule, initial);
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="index" value={String(index)} />
      <Submit className="btn danger" busy="Removing…">
        Remove
      </Submit>
      <Problems errors={state.errors} />
    </form>
  );
}

export function UnlinkRepositoryForm({ project, flowsPath }: { project: string; flowsPath: string }) {
  const [state, action] = useActionState(unlinkRepository, initial);
  return (
    <form action={action}>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <details>
        <summary className="btn danger">Unlink the repository…</summary>
        <p className="hint">
          The project goes back to the tests in its folder, <span className="mono">{flowsPath}</span>. Nothing changes in the repository.
        </p>
        <div className="actions mt">
          <Submit className="btn danger solid" busy="Unlinking…">
            Yes, unlink it
          </Submit>
        </div>
      </details>
    </form>
  );
}

export function DeleteProjectForm({ project }: { project: string }) {
  const [state, action] = useActionState(deleteProject, initial);
  const f = state.errors?.fields ?? {};
  return (
    <form action={action} className="card danger-zone" noValidate>
      <h2>Delete this project</h2>
      <p className="hint">This deletes the project, its environments, schedules and run history in Chainwright. The test files in its folder are not touched.</p>
      <Problems errors={state.errors && state.errors.general.length > 0 ? state.errors : undefined} />
      <input type="hidden" name="project" value={project} />
      <Field id="confirm" label={`Type ${project} to confirm`} error={f['confirm']}>
        <input id="confirm" name="confirm" className="mono" autoComplete="off" defaultValue={state.values?.['confirm'] ?? ''} aria-invalid={Boolean(f['confirm'])} aria-describedby={describedBy('confirm', f['confirm'])} />
      </Field>
      <div className="actions">
        <Submit className="btn danger solid" busy="Deleting…">
          Delete project
        </Submit>
      </div>
    </form>
  );
}

const blankRow = (): SettingRow => ({ key: '', value: '', kind: 'text' });

/** Create or change an environment: settings as rows, secret names as a list, other sections as YAML. */
export function EnvironmentEditor({ project, mode, start }: { project: string; mode: 'new' | 'edit'; start: EnvironmentForm }) {
  const [state, action] = useActionState(saveEnvironment, initial);
  const [form, setForm] = useState<EnvironmentForm>(() => ({
    ...start,
    settings: start.settings.length > 0 ? start.settings : [blankRow()],
    secrets: start.secrets.length > 0 ? start.secrets : [''],
  }));
  // The form keeps its own state, so a refused save shows exactly what was typed.
  const current = form;
  const f = state.errors?.fields ?? {};
  const update = (next: Partial<EnvironmentForm>) => setForm({ ...current, ...next });
  const setRow = (i: number, change: Partial<SettingRow>) => update({ settings: current.settings.map((r, j) => (j === i ? { ...r, ...change } : r)) });
  const setSecret = (i: number, value: string) => update({ secrets: current.secrets.map((s, j) => (j === i ? value : s)) });

  return (
    <form action={action} className="card" noValidate>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="mode" value={mode} />
      <input type="hidden" name="form" value={JSON.stringify(current)} />

      {mode === 'new' ? (
        <Field id="env-name" label="Name" hint="For example dev, uat or staging. It cannot change later." error={f['name']}>
          <input id="env-name" value={current.name} onChange={(e) => update({ name: e.target.value })} className="mono" autoComplete="off" aria-invalid={Boolean(f['name'])} aria-describedby={describedBy('env-name', f['name'], true)} />
        </Field>
      ) : f['name'] ? (
        <p className="err">{f['name']}</p>
      ) : null}

      <section className="rows" aria-labelledby="settings-h">
        <h2 id="settings-h">Settings</h2>
        <p className="hint">Addresses and values the tests use, as {'${env.name}'}. Passwords and keys go under Secrets, not here.</p>
        <div className="rowgrid" aria-hidden="true">
          <span className="rowhead">Name</span>
          <span className="rowhead">Value</span>
          <span />
        </div>
        {current.settings.map((row, i) => {
          const err = f[settingField(i)];
          const n = i + 1;
          return (
            <div className="rowgrid" key={i}>
              <input aria-label={`Setting ${n} name`} value={row.key} onChange={(e) => setRow(i, { key: e.target.value })} className="mono" autoComplete="off" placeholder="baseUrl" aria-invalid={Boolean(err)} />
              <input aria-label={`Setting ${n} value`} value={row.value} onChange={(e) => setRow(i, { value: e.target.value })} className={row.kind === 'json' ? 'mono' : undefined} autoComplete="off" placeholder="https://staging.example.com" aria-invalid={Boolean(err)} />
              <button type="button" className="btn sm link" onClick={() => update({ settings: current.settings.filter((_, j) => j !== i) })} aria-label={`Remove setting ${n}`}>
                Remove
              </button>
              {err ? <span className="err">{err}</span> : null}
            </div>
          );
        })}
        <div>
          <button type="button" className="btn sm" onClick={() => update({ settings: [...current.settings, blankRow()] })}>
            Add a setting
          </button>
        </div>
      </section>

      <section className="rows" aria-labelledby="secrets-h">
        <h2 id="secrets-h">Secrets</h2>
        <p className="hint">Names only, such as login_pin. Values are never stored in Chainwright; runs read them from the secret store. Tests use them as {'${secrets.name}'}.</p>
        {current.secrets.map((name, i) => {
          const err = f[secretField(i)];
          return (
            <div className="rowgrid one" key={i}>
              <input aria-label={`Secret ${i + 1} name`} value={name} onChange={(e) => setSecret(i, e.target.value)} className="mono" autoComplete="off" placeholder="login_pin" aria-invalid={Boolean(err)} />
              <button type="button" className="btn sm link" onClick={() => update({ secrets: current.secrets.filter((_, j) => j !== i) })} aria-label={`Remove secret ${i + 1}`}>
                Remove
              </button>
              {err ? <span className="err">{err}</span> : null}
            </div>
          );
        })}
        <div>
          <button type="button" className="btn sm" onClick={() => update({ secrets: [...current.secrets, ''] })}>
            Add a secret
          </button>
        </div>
      </section>

      <details className="adv" open={Boolean(f['advanced']) || current.advanced.trim() !== ''}>
        <summary>Test data, databases, web, USSD, SMS, mobile and load test settings</summary>
        <div className="field wide">
          <label htmlFor="advanced">As YAML, the same as in an env file</label>
          <textarea id="advanced" value={current.advanced} onChange={(e) => update({ advanced: e.target.value })} spellCheck={false} placeholder={'data:\n  customer: { msisdn: "254700000001" }\ndatabases:\n  core: { engine: postgres, host: db, passwordSecret: core_db_password }\nussd:\n  url: http://ussd.test.internal/ussd\n  serviceCode: "*123#"\nsms:\n  inbox: http://telco-sim:8072\n  tokenSecret: telco_sim_token\nmobile:\n  server: http://appium:4723\n  app: /builds/agent.apk\nperf:\n  hosts: [api.staging.internal]\n  maxUsers: 200'} aria-invalid={Boolean(f['advanced'])} aria-describedby={f['advanced'] ? 'advanced-err' : undefined} />
          {f['advanced'] ? (
            <span className="err" id="advanced-err">
              {f['advanced']}
            </span>
          ) : null}
        </div>
      </details>

      <div className="actions">
        <Submit busy="Saving…">{mode === 'new' ? 'Create environment' : 'Save changes'}</Submit>
        <a className="btn" href={`/projects/${encodeURIComponent(project)}/environments`}>
          Cancel
        </a>
      </div>
    </form>
  );
}

export function DeleteEnvironmentForm({ project, name }: { project: string; name: string }) {
  const [state, action] = useActionState(deleteEnvironment, initial);
  return (
    <form action={action} className="card danger-zone">
      <h2>Delete this environment</h2>
      <p className="hint">Runs and schedules that use {name} will stop working until they use another environment.</p>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="name" value={name} />
      <details>
        <summary className="btn danger">Delete {name}…</summary>
        <div className="actions mt">
          <Submit className="btn danger solid" busy="Deleting…">
            Yes, delete {name}
          </Submit>
        </div>
      </details>
    </form>
  );
}

const ROWS_HINT = 'A header line with the column names, then one line per row. Add a _key column to name each row (pools need one per row) and _label for how runs show it. Write secrets as secret:<name>, never their values.';

/** Creates a data set from pasted CSV, YAML or JSON, or replaces all of its rows (build plan 11.5). */
export function DataSetEditor({ project, mode, start }: { project: string; mode: 'new' | 'edit'; start: DataSetValues }) {
  const [state, action] = useActionState(saveDataSet, initial);
  const [form, setForm] = useState<DataSetValues>(start);
  const f = state.errors?.fields ?? {};
  const update = (next: Partial<DataSetValues>) => setForm({ ...form, ...next });
  return (
    <form action={action} className="card" noValidate aria-label={mode === 'new' ? 'New data set' : 'Replace the rows'}>
      {mode === 'edit' ? <h2>Replace the rows</h2> : null}
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="mode" value={mode} />
      {mode === 'new' ? (
        <Field id="ds-name" label="Name" hint="Flows use it as data: { set: name } or, for accounts one test uses at a time, data: { pool: name }." error={f['name']}>
          <input id="ds-name" name="name" value={form.name} onChange={(e) => update({ name: e.target.value })} className="mono" autoComplete="off" required aria-invalid={Boolean(f['name'])} aria-describedby={describedBy('ds-name', f['name'], true)} />
        </Field>
      ) : (
        <input type="hidden" name="name" value={form.name} />
      )}
      <Field id="ds-format" label="Format" error={f['format']}>
        <select id="ds-format" name="format" value={form.format} onChange={(e) => update({ format: e.target.value })} aria-invalid={Boolean(f['format'])} aria-describedby={describedBy('ds-format', f['format'])}>
          <option value="csv">CSV</option>
          <option value="yaml">YAML</option>
          <option value="json">JSON</option>
        </select>
      </Field>
      <div className="field wide">
        <label htmlFor="ds-content">Rows</label>
        <textarea
          id="ds-content"
          name="content"
          className="mono"
          rows={10}
          value={form.content}
          onChange={(e) => update({ content: e.target.value })}
          spellCheck={false}
          aria-invalid={Boolean(f['content'])}
          aria-describedby={describedBy('ds-content', f['content'], true)}
        />
        {f['content'] ? (
          <span className="err" id="ds-content-err">
            {f['content']}
          </span>
        ) : (
          <span className="hint" id="ds-content-hint">
            {ROWS_HINT}
          </span>
        )}
      </div>
      <div className="actions">
        <Submit busy="Saving…">{mode === 'new' ? 'Create data set' : 'Save the rows'}</Submit>
      </div>
    </form>
  );
}

export function DeleteDataSetForm({ project, name }: { project: string; name: string }) {
  const [state, action] = useActionState(deleteDataSet, initial);
  return (
    <form action={action} className="card danger-zone">
      <h2>Delete this data set</h2>
      <p className="hint">Flows that use {name} cannot run until it is uploaded again. Runs already started keep their rows.</p>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="name" value={name} />
      <details>
        <summary className="btn danger">Delete {name}…</summary>
        <div className="actions mt">
          <Submit className="btn danger solid" busy="Deleting…">
            Yes, delete {name}
          </Submit>
        </div>
      </details>
    </form>
  );
}

/** Releases one lease by hand, after a warning that its run may still be using the row. */
export function ReleaseLeaseForm({ project, name, lease, row }: { project: string; name: string; lease: string; row: string }) {
  const [state, action] = useActionState(releaseLease, initial);
  return (
    <form action={action} className="release">
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="name" value={name} />
      <input type="hidden" name="lease" value={lease} />
      <input type="hidden" name="row" value={row} />
      <details>
        <summary className="btn danger">Release…</summary>
        <p className="hint">Another run may take {row} straight away, even if this run is still using it. Release only a row a stuck run holds.</p>
        <Submit className="btn danger solid" busy="Releasing…">
          Yes, release {row}
        </Submit>
      </details>
    </form>
  );
}
