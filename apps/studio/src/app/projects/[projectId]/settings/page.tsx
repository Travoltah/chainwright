import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { ChecksForm, DeleteProjectForm, ProjectSettingsForm, RepositoryForm, SyncRepositoryForm, TurnOffChecksForm, UnlinkRepositoryForm } from '../../../../components/forms';
import { can } from '../../../../lib/access';
import { formatDate } from '../../../../lib/format';
import { checksForm, checksText, repositoryName, shortCommit } from '../../../../lib/repository';
import { environmentNames, loadProject, whoAmI } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function ProjectSettings({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ saved?: string; repository?: string }> }) {
  const { projectId } = await params;
  const { saved, repository: repoEvent } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/settings`;
  const me = await whoAmI(here);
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
  const environments = repo && mayEdit ? await environmentNames(project.slug, here) : [];
  const repoNotice: Record<string, string> = {
    linked: 'Linked the repository. The tests now come from GitHub.',
    synced: 'Pulled the repository.',
    unlinked: 'Unlinked the repository. The tests come from the project folder again.',
    checks: 'Saved the pull request checks. The next pull request runs them.',
    'checks-off': 'Turned pull request checks off.',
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
        <h2 id="repo-h">Tests from GitHub</h2>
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
            The tests come from the folder <span className="mono">{project.flowsPath}</span>. Link a GitHub repository to take them from a branch instead; the
            Chainwright GitHub App must be installed on it (see the GitHub guide in the docs).
          </p>
        )}
        {mayEdit ? (
          <details className="adv" open={!repo}>
            <summary>{repo ? 'Change the repository, branch or folder' : 'Link a repository'}</summary>
            <RepositoryForm project={project.slug} current={repo ? { repository: `${repo.owner}/${repo.repo}`, branch: repo.branch, path: repo.path } : undefined} />
          </details>
        ) : null}
        {mayEdit && repo ? <UnlinkRepositoryForm project={project.slug} flowsPath={project.flowsPath} /> : null}
      </section>
      {repo ? (
        <section className="card" aria-labelledby="checks-h">
          <h2 id="checks-h">Pull request checks</h2>
          <p>{checksText(repo.checks, repo.branch)}</p>
          <p className="hint">
            The tests run from each pull request&apos;s own commit when it is opened or gets new commits, and the pull request shows a status named{' '}
            <span className="mono">chainwright/{project.slug}</span>. Pull requests from forks are not run, because the tests would use this project&apos;s environment and
            its secrets. The GitHub App&apos;s webhook must be set up (see the GitHub guide in the docs).
          </p>
          {mayEdit ? (
            <>
              <details className="adv" open={!repo.checks}>
                <summary>{repo.checks ? 'Change the tests or environment' : 'Choose the tests to run on pull requests'}</summary>
                <ChecksForm project={project.slug} branch={repo.branch} environments={environments} current={checksForm(repo.checks)} on={Boolean(repo.checks)} />
              </details>
              {repo.checks ? <TurnOffChecksForm project={project.slug} /> : null}
            </>
          ) : null}
        </section>
      ) : null}
      {can(me, 'projects.delete') ? <DeleteProjectForm project={project.slug} /> : null}
    </Shell>
  );
}
