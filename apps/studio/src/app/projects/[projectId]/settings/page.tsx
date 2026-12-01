import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { DeleteProjectForm, ProjectSettingsForm } from '../../../../components/forms';
import { can } from '../../../../lib/access';
import { formatDate } from '../../../../lib/format';
import { loadProject, whoAmI } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function ProjectSettings({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ saved?: string }> }) {
  const { projectId } = await params;
  const { saved } = await searchParams;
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
      {mayEdit ? <ProjectSettingsForm project={project.slug} name={project.name} flowsPath={project.flowsPath} /> : null}
      {can(me, 'projects.delete') ? <DeleteProjectForm project={project.slug} /> : null}
    </Shell>
  );
}
