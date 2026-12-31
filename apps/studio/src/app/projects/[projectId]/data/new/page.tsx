import Link from 'next/link';
import { Shell } from '../../../../../components/Shell';
import { DataSetEditor } from '../../../../../components/forms';
import { can, notAllowed } from '../../../../../lib/access';
import { loadProject, whoAmI } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function NewDataSet({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const here = `/projects/${encodeURIComponent(projectId)}/data/new`;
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
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  return (
    <Shell me={me} project={project} current="data">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / <Link href={`${base}/data`}>Test data</Link> / New data set
      </p>
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>New data set</h1>
          <p>Paste the rows from a spreadsheet saved as CSV, or write them as YAML or JSON.</p>
        </div>
      </div>
      {can(me, 'dataSets.write') ? (
        <DataSetEditor project={project.slug} mode="new" start={{ name: '', format: 'csv', content: '' }} />
      ) : (
        <p className="problem" role="alert">
          {notAllowed(me, 'create data sets')}
        </p>
      )}
    </Shell>
  );
}
