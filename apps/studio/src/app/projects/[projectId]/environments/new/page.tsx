import Link from 'next/link';
import { Shell } from '../../../../../components/Shell';
import { EnvironmentEditor } from '../../../../../components/forms';
import { can, notAllowed } from '../../../../../lib/access';
import { loadProject, whoAmI } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function NewEnvironment({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const here = `/projects/${encodeURIComponent(projectId)}/environments/new`;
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
  return (
    <Shell me={me} project={project} current="environments">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={`/projects/${encodeURIComponent(project.slug)}`}>{project.name}</Link> / <Link href={`/projects/${encodeURIComponent(project.slug)}/environments`}>Environments</Link> / New environment
      </p>
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>New environment</h1>
          <p>The addresses and values tests use when they run here.</p>
        </div>
      </div>
      {can(me, 'environments.write') ? (
        <EnvironmentEditor project={project.slug} mode="new" start={{ name: '', settings: [], secrets: [], advanced: '' }} />
      ) : (
        <p className="problem" role="alert">
          {notAllowed(me, 'create environments')}
        </p>
      )}
    </Shell>
  );
}
