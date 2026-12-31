import Link from 'next/link';
import { StartRecordingForm } from '../../../../components/recorder';
import { Shell } from '../../../../components/Shell';
import { can, notAllowed } from '../../../../lib/access';
import { environmentNames, loadProject, whoAmI } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

/** Record a test (build plan 17.2b, ADR 0060): choose where the recording browser starts. */
export default async function RecordPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const here = `/projects/${encodeURIComponent(projectId)}/record`;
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
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={`${base}/tests`}>{project.name}</Link> / Record a test
    </p>
  );
  if (!can(me, 'flows.write')) {
    return (
      <Shell me={me} project={project} current="tests">
        {crumbs}
        <p className="problem" role="alert">
          {notAllowed(me, 'record tests')}
        </p>
      </Shell>
    );
  }
  const environments = await environmentNames(project.slug, here);
  return (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Record a test</h1>
          <p>
            A browser opens on the environment&apos;s site and shows here. Use the site as a person would; each click, entry and choice becomes a
            step&apos;s action, with the names people see on the page. Then save it as a new test, or as the last step of one you have.
          </p>
        </div>
      </div>
      <section className="card">
        {environments.length ? (
          <StartRecordingForm project={project.slug} environments={environments} />
        ) : (
          <p className="problem">
            Recording needs an environment with the site&apos;s address (web.baseUrl). <Link href={`${base}/environments`}>Add an environment</Link> first.
          </p>
        )}
      </section>
      <p className="hint">On your own machine, cw record does the same in a browser window there.</p>
    </Shell>
  );
}
