import Link from 'next/link';
import { Shell } from '../../../../../components/Shell';
import { RunView } from '../../../../../components/runs';
import { can } from '../../../../../lib/access';
import { formatDate } from '../../../../../lib/format';
import type { HealProposal } from '../../../../../lib/heal';
import type { ScreenshotReview } from '../../../../../lib/screenshots';
import { runTitle, type RunDetail } from '../../../../../lib/runs';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

export default async function RunPage({ params, searchParams }: { params: Promise<{ projectId: string; runId: string }>; searchParams: Promise<{ cancelled?: string; rerunOf?: string }> }) {
  const { projectId, runId } = await params;
  const { cancelled, rerunOf } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`;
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
  const runs = `/projects/${encodeURIComponent(project.slug)}/runs`;
  const res = await callApi<RunDetail | ApiErrorBody>(`/v1/runs/${encodeURIComponent(runId)}`, here);
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={`/projects/${encodeURIComponent(project.slug)}/tests`}>{project.name}</Link> / <Link href={runs}>Runs</Link> /{' '}
      <span className="mono">{runId.slice(0, 8)}</span>
    </p>
  );
  if (res.status !== 200) {
    return (
      <Shell me={me} project={project} current="runs">
        {crumbs}
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The run could not be loaded (HTTP ${res.status}).`}
        </p>
      </Shell>
    );
  }
  const run = res.body as RunDetail;
  // A step whose heal candidate became a proposed fix links to it (12.4c); only web steps that looked have one.
  const looked = run.steps.some((s) => s.heal?.candidate);
  const fixes = looked ? await callApi<{ proposals: HealProposal[] }>(`/v1/projects/${encodeURIComponent(project.slug)}/heal-proposals?status=all`, here) : undefined;
  const proposals = fixes?.status === 200 ? fixes.body.proposals : [];
  // A step whose visual check failed links to its screenshot review (16.1c).
  const shots = run.steps.some((s) => s.visual)
    ? await callApi<{ reviews: ScreenshotReview[] }>(`/v1/projects/${encodeURIComponent(project.slug)}/screenshot-reviews?status=all`, here)
    : undefined;
  const reviews = shots?.status === 200 ? shots.body.reviews : [];

  return (
    <Shell me={me} project={project} current="runs">
      {crumbs}
      {cancelled ? (
        <p className="notice" role="status">
          Cancelling: the running step stops, cleanup steps still run, and the rest are skipped.
        </p>
      ) : null}
      {rerunOf ? (
        <p className="notice" role="status">
          Started again with the same tests, environment and seed as{' '}
          <Link className="mono" href={`${runs}/${encodeURIComponent(rerunOf)}`}>
            run {rerunOf.slice(0, 8)}
          </Link>
          . The tests and test data are read as they are now.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">Run {run.id.slice(0, 8)}</p>
          <h1>{runTitle(run)}</h1>
          <p>Queued {formatDate(run.queuedAt)}.</p>
        </div>
      </div>
      <RunView start={run} project={project.slug} canCancel={can(me, 'runs.cancel')} canRerun={can(me, 'runs.start')} proposals={proposals} reviews={reviews} />
    </Shell>
  );
}
