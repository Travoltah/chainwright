import Link from 'next/link';
import { FlowBuilder } from '../../../../components/FlowBuilder';
import { Shell } from '../../../../components/Shell';
import { can } from '../../../../lib/access';
import { FROM_GIT_NOTE } from '../../../../lib/repository';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function BuilderPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ file?: string }> }) {
  const { projectId } = await params;
  const { file } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/builder${file ? `?file=${encodeURIComponent(file)}` : ''}`;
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
  const tests = `/projects/${encodeURIComponent(project.slug)}/tests`;
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={tests}>{project.name}</Link> / {file ?? 'Visual builder'}
    </p>
  );
  const fail = (text: string) => (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <p className="problem" role="alert">
        {text}
      </p>
    </Shell>
  );
  if (!file) return fail('Open the visual builder from a test: choose a test on the Tests page, then Open in the visual builder.');

  const res = await callApi<{ file: string; content: string; hash: string } | ApiErrorBody>(
    `/v1/projects/${encodeURIComponent(project.slug)}/flows/source?file=${encodeURIComponent(file)}`,
    here,
  );
  if (res.status !== 200) return fail((res.body as ApiErrorBody).error?.message ?? `The test could not be loaded (HTTP ${res.status}).`);
  const source = res.body as { file: string; content: string; hash: string };
  // A linked project's tests change in the repository, not here (ADR 0030).
  const canWrite = can(me, 'flows.write') && !project.repository;

  return (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Visual builder</h1>
          <p>
            The test as a diagram next to its YAML. A change in either shows in the other straight away.
            {canWrite ? ' Nothing is saved until you select Save changes.' : project.repository ? ` ${FROM_GIT_NOTE}` : ' Your role can look but not change tests.'}
          </p>
        </div>
      </div>
      <FlowBuilder project={project.slug} file={source.file} start={{ content: source.content, hash: source.hash }} canWrite={canWrite} />
    </Shell>
  );
}
