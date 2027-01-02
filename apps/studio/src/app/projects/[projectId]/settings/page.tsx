import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { ChecksForm, DeleteProjectForm, PersonRoleForm, RemovePersonForm, JiraForm, NotificationChannelForm, NotificationRuleForm, RemoveChannelForm, RemoveRuleForm, TestMessageForm, UnlinkJiraForm, ProjectSettingsForm, RepositoryForm, SyncRepositoryForm, TurnOffChecksForm, UnlinkRepositoryForm } from '../../../../components/forms';
import { can, roleName } from '../../../../lib/access';
import { personNotice, rolesUpTo } from '../../../../lib/people';
import { formatDate } from '../../../../lib/format';
import { jiraForm, jiraText } from '../../../../lib/jira';
import { channelText, notificationsText, ruleText } from '../../../../lib/notifications';
import { checksForm, checksText, gitWords, repositoryName, shortCommit } from '../../../../lib/repository';
import { environmentNames, loadJira, loadNotifications, loadPeople, loadProject, whoAmI } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function ProjectSettings({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ saved?: string; repository?: string; jira?: string; notifications?: string; channel?: string; people?: string; person?: string; role?: string }> }) {
  const { projectId } = await params;
  const { saved, repository: repoEvent, jira: jiraEvent, notifications: notifyEvent, channel: testedChannel, people: peopleEvent, person, role: givenRole } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/settings`;
  const me = await whoAmI(here, projectId);
  const { project, problem } = await loadProject(projectId, here);
  if (!project) {
    return (
      <Shell me={me} current="projects">
        <p className="problem" role="alert">
          {problem}
        </p>
      </Shell>
    );
  }
  const mayEdit = can(me, 'projects.update');
  const repo = project.repository;
  const environments = mayEdit ? await environmentNames(project.slug, here) : [];
  const jira = await loadJira(project.slug, here);
  const notifications = await loadNotifications(project.slug, here);
  const people = await loadPeople(project.slug, here);
  const mayManagePeople = can(me, 'people.manage');
  const peopleNotice = personNotice(peopleEvent, person, givenRole);
  const notifyNotice: Record<string, string> = {
    'channel-added': 'Added the channel. Send a test message to check it, then add a rule for it.',
    'channel-removed': 'Removed the channel and its rules.',
    'rule-added': 'Added the rule. It applies to runs that finish from now on.',
    'rule-removed': 'Removed the rule.',
    tested: `Sent a test message to ${testedChannel ?? 'the channel'}. Check that it arrived.`,
  };
  const jiraNotice: Record<string, string> = {
    linked: 'Linked Jira. Failing tests of the next failed runs are filed there.',
    unlinked: 'Stopped filing in Jira. Issues already filed stay in Jira.',
  };
  // The host's own words: GitHub's pull requests, GitLab's merge requests.
  const words = gitWords(repo?.provider);
  const Request = `${words.request[0]?.toUpperCase()}${words.request.slice(1)}`;
  const repoNotice: Record<string, string> = {
    linked: `Linked the repository. The tests now come from ${words.host}.`,
    synced: 'Pulled the repository.',
    unlinked: 'Unlinked the repository. The tests come from the project folder again.',
    checks: `Saved the ${words.request} checks. The next ${words.request} runs them.`,
    'checks-off': `Turned ${words.request} checks off.`,
  };

  return (
    <Shell me={me} project={project} current="settings">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={`/projects/${encodeURIComponent(project.slug)}`}>{project.name}</Link> / Settings
      </p>
      {saved ? (
        <p className="notice" role="status">
          Saved the project.
        </p>
      ) : null}
      {jiraEvent && jiraNotice[jiraEvent] ? (
        <p className="notice" role="status">
          {jiraNotice[jiraEvent]}
        </p>
      ) : null}
      {notifyEvent && notifyNotice[notifyEvent] ? (
        <p className="notice" role="status">
          {notifyNotice[notifyEvent]}
        </p>
      ) : null}
      {repoEvent && repoNotice[repoEvent] ? (
        <p className="notice" role="status">
          {repoNotice[repoEvent]}
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Project settings</h1>
        </div>
      </div>
      <section className="card">
        <dl className="kv">
          <dt>Slug</dt>
          <dd className="mono">{project.slug}</dd>
          <dt>Created</dt>
          <dd>{formatDate(project.createdAt)}</dd>
          {!mayEdit ? (
            <>
              <dt>Name</dt>
              <dd>{project.name}</dd>
              <dt>Tests folder</dt>
              <dd className="mono">{project.flowsPath}</dd>
            </>
          ) : null}
        </dl>
        {!mayEdit ? <p className="hint">Your role can view these settings but not change them.</p> : null}
      </section>
      {mayEdit ? <ProjectSettingsForm project={project.slug} name={project.name} flowsPath={project.flowsPath} linked={Boolean(repo)} /> : null}
      <section className="card" aria-labelledby="repo-h">
        <h2 id="repo-h">{repo ? `Tests from ${words.host}` : 'Tests from a Git repository'}</h2>
        {repo ? (
          <>
            <dl className="kv">
              <dt>Repository</dt>
              <dd className="mono">{repositoryName(repo)}</dd>
              <dt>Branch</dt>
              <dd className="mono">{repo.branch}</dd>
              <dt>Commit</dt>
              <dd>
                <span className="mono">{shortCommit(repo.commit)}</span>
                {repo.syncedAt ? <span className="hint">, pulled {formatDate(repo.syncedAt)}</span> : null}
              </dd>
            </dl>
            {repo.syncError ? (
              <p className="problem" role="alert">
                The last pull failed, so the tests still come from commit <span className="mono">{shortCommit(repo.commit)}</span>. {repo.syncError}
              </p>
            ) : null}
            {can(me, 'runs.start') ? <SyncRepositoryForm project={project.slug} back={here} /> : null}
            <p className="hint">Chainwright pulls the branch every few minutes. Runs and schedules use the commit shown here.</p>
          </>
        ) : (
          <p className="hint">
            The tests come from the folder <span className="mono">{project.flowsPath}</span>. Link a GitHub, GitLab or Bitbucket repository to take them from a
            branch instead; on GitHub the Chainwright GitHub App must be installed on it, on GitLab and Bitbucket the server&apos;s access token must reach it (see
            the guides in the docs).
          </p>
        )}
        {mayEdit ? (
          <details className="adv" open={!repo}>
            <summary>{repo ? 'Change the repository, branch or folder' : 'Link a repository'}</summary>
            <RepositoryForm project={project.slug} current={repo ? { provider: repo.provider ?? 'github', repository: `${repo.owner}/${repo.repo}`, branch: repo.branch, path: repo.path } : undefined} />
          </details>
        ) : null}
        {mayEdit && repo ? <UnlinkRepositoryForm project={project.slug} flowsPath={project.flowsPath} /> : null}
      </section>
      {repo ? (
        <section className="card" aria-labelledby="checks-h">
          <h2 id="checks-h">{Request} checks</h2>
          <p>{checksText(repo.checks, repo.branch, repo.provider)}</p>
          <p className="hint">
            The tests run from each {words.request}&apos;s own commit when it is opened or gets new commits, and the {words.request} shows a status named{' '}
            <span className="mono">chainwright/{project.slug}</span>. {Request}s from forks are not run, because the tests would use this project&apos;s environment and
            its secrets. {repo.provider === 'gitlab' ? "The project's webhook must be set up" : repo.provider === 'bitbucket' ? "The repository's webhook must be set up" : "The GitHub App's webhook must be set up"} (see the {words.host} guide in the
            docs).
          </p>
          {mayEdit ? (
            <>
              <details className="adv" open={!repo.checks}>
                <summary>{repo.checks ? 'Change the tests or environment' : `Choose the tests to run on ${words.request}s`}</summary>
                <ChecksForm project={project.slug} branch={repo.branch} environments={environments} current={checksForm(repo.checks)} on={Boolean(repo.checks)} request={words.request} />
              </details>
              {repo.checks ? <TurnOffChecksForm project={project.slug} request={words.request} /> : null}
            </>
          ) : null}
        </section>
      ) : null}
      <section className="card" aria-labelledby="jira-h">
        <h2 id="jira-h">Defects in Jira</h2>
        <p>{jiraText(jira)}</p>
        {jira ? (
          <p className="hint">
            Filed by <span className="mono">{jira.email}</span> with the API token in the secret <span className="mono">{jira.tokenSecret}</span>. Each issue links to its run,
            where the steps, requests, responses and screenshots are.
          </p>
        ) : (
          <p className="hint">Link a Jira Cloud project to file each failing test as an issue. The API token goes on the server as a secret first (see the Jira guide in the docs).</p>
        )}
        {mayEdit ? (
          <>
            <details className="adv" open={!jira}>
              <summary>{jira ? 'Change the Jira link' : 'Link Jira'}</summary>
              <JiraForm project={project.slug} current={jiraForm(jira)} linked={Boolean(jira)} />
            </details>
            {jira ? <UnlinkJiraForm project={project.slug} /> : null}
          </>
        ) : null}
      </section>
      <section className="card" aria-labelledby="notifications-h">
        <h2 id="notifications-h">Notifications</h2>
        <p>{notificationsText(notifications)}</p>
        {notifications && notifications.channels.length > 0 ? (
          <>
            <h3>Channels</h3>
            <ul className="channels">
              {notifications.channels.map((c) => (
                <li key={c.name} data-channel={c.name}>
                  <span className="mono">{c.name}</span> <span className="hint">{channelText(c)}</span>
                  {mayEdit ? (
                    <span className="row-actions">
                      <TestMessageForm project={project.slug} channel={c.name} />
                      <RemoveChannelForm project={project.slug} channel={c.name} />
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            <h3>Rules</h3>
            {notifications.rules.length > 0 ? (
              <ul className="rules">
                {notifications.rules.map((r, i) => (
                  <li key={`${r.channel}-${r.when}-${i}`} data-rule={i}>
                    {ruleText(r)}: post to <span className="mono">{r.channel}</span>
                    {mayEdit ? <RemoveRuleForm project={project.slug} index={i} /> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">No rules yet.</p>
            )}
          </>
        ) : (
          <p className="hint">
            Post failed runs, and the run that fixes them, to a Slack or Microsoft Teams channel. The webhook or bot token goes on the server as a secret first (see the
            notifications guide in the docs).
          </p>
        )}
        {mayEdit ? (
          <>
            <details className="adv" open={!notifications}>
              <summary>Add a channel</summary>
              <NotificationChannelForm project={project.slug} />
            </details>
            {notifications && notifications.channels.length > 0 ? (
              <details className="adv" open={notifications.rules.length === 0}>
                <summary>Add a rule</summary>
                <NotificationRuleForm project={project.slug} channels={notifications.channels} environments={environments} />
              </details>
            ) : null}
          </>
        ) : null}
      </section>
      <section className="card" aria-labelledby="people-h">
        <h2 id="people-h">People</h2>
        {peopleNotice ? (
          <p className="notice" role="status">
            {peopleNotice}
          </p>
        ) : null}
        <p className="hint">
          Everyone signed in has their usual role here, from Keycloak. A role given here replaces it inside this project only, higher or lower: a Viewer elsewhere can
          write tests here, or someone trusted elsewhere can only look.
        </p>
        {people.length > 0 ? (
          <ul className="people">
            {people.map((p) => (
              <li key={p.username} data-person={p.username}>
                <span className="mono">{p.username}</span> <span className="pill">{roleName(p.role)}</span>{' '}
                <span className="hint">
                  given by {p.grantedBy.replace(/^user:/, '')}, {formatDate(p.grantedAt)}
                </span>
                {mayManagePeople ? <RemovePersonForm project={project.slug} username={p.username} /> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">Nobody has a role of their own in this project yet.</p>
        )}
        {mayManagePeople ? (
          <details className="adv" open={people.length === 0 || Boolean(peopleEvent)}>
            <summary>Give someone a role in this project</summary>
            <PersonRoleForm project={project.slug} roles={rolesUpTo(me.role)} />
          </details>
        ) : null}
      </section>
      {can(me, 'projects.delete') ? <DeleteProjectForm project={project.slug} /> : null}
    </Shell>
  );
}
