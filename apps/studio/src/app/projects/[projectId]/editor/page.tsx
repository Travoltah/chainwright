import Link from 'next/link';
import { FlowEditor } from '../../../../components/FlowEditor';
import { Shell } from '../../../../components/Shell';
import { can, notAllowed } from '../../../../lib/access';
import type { FlowListing } from '../../../../lib/flows';
import { fromGitNote, type PullRequestRef } from '../../../../lib/repository';
import { callApi, environmentNames, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

interface Source {
  file: string;
  content: string;
  hash: string;
  listing: FlowListing;
}

export default async function EditorPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ file?: string; folder?: string }> }) {
  const { projectId } = await params;
  const { file, folder } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/editor${file ? `?file=${encodeURIComponent(file)}` : ''}`;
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
  const tests = `/projects/${encodeURIComponent(project.slug)}/tests`;
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={tests}>{project.name}</Link> / {file ? file : 'New test'}
    </p>
  );
  if (!can(me, 'flows.write')) {
    return (
      <Shell me={me} project={project} current="tests">
        {crumbs}
        <p className="problem" role="alert">
          {notAllowed(me, 'change tests')}
        </p>
      </Shell>
    );
  }

  let start: { content: string; hash: string } | undefined;
  let broken: string[] = [];
  let pullRequest: PullRequestRef | null = null;
  if (file) {
    // For a project linked to a Git host, continue from the person's open pull request when they have one (ADR 0031).
    const mine = project.repository ? '&version=mine' : '';
    const res = await callApi<(Source & { pullRequest?: PullRequestRef | null }) | ApiErrorBody>(
      `/v1/projects/${encodeURIComponent(project.slug)}/flows/source?file=${encodeURIComponent(file)}${mine}`,
      here,
    );
    if (res.status !== 200) {
      return (
        <Shell me={me} project={project} current="tests">
          {crumbs}
          <p className="problem" role="alert">
            {(res.body as ApiErrorBody).error?.message ?? `The test could not be loaded (HTTP ${res.status}).`}
          </p>
        </Shell>
      );
    }
    const source = res.body as Source & { pullRequest?: PullRequestRef | null };
    start = { content: source.content, hash: source.hash };
    pullRequest = source.pullRequest ?? null;
    broken = source.listing.issues.filter((i) => i.level === 'error').map((i) => `${i.line ? `Line ${i.line}: ` : ''}${i.message}`);
  }
  const environments = await environmentNames(project.slug, here);
  const idPrefix = /^[a-z][a-z0-9-]*$/.test(project.slug) ? project.slug : '';

  return (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>{file ? 'Edit in plain English' : 'New test'}</h1>
          <p>Write each step as a sentence and choose its channel. The AI Author writes the technical part; you check it and save.</p>
        </div>
      </div>
      {project.repository ? <p className="hint">{fromGitNote(project.repository.provider)}</p> : null}
      {broken.length > 0 ? (
        <div className="problem" role="alert">
          <b>
            This test has errors the editor cannot fix. Saving is refused until they are fixed in the file, for example in
            the <a href={`/projects/${encodeURIComponent(project.slug)}/builder?file=${encodeURIComponent(file ?? '')}`}>visual builder</a>.
          </b>
          <ul>
            {broken.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <FlowEditor
        project={project.slug}
        mode={file ? 'edit' : 'new'}
        {...(file ? { file } : {})}
        folder={folder ?? ''}
        {...(start ? { start } : {})}
        environments={environments}
        {...(project.repository ? { linked: { branch: project.repository.branch, provider: project.repository.provider }, pullRequest } : {})}
        canAuthor={can(me, 'flows.author')}
        idPrefix={idPrefix}
      />
    </Shell>
  );
}
