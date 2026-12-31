import Link from 'next/link';
import { ScreenshotActions } from '../../../../components/screenshots';
import { Shell } from '../../../../components/Shell';
import { can } from '../../../../lib/access';
import { formatDate } from '../../../../lib/format';
import {
  approveHint,
  pictureSrc,
  REVIEW_FILTERS,
  reviewActions,
  reviewFilter,
  reviewLine,
  reviewStatus,
  type ScreenshotReview,
} from '../../../../lib/screenshots';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

/**
 * Screenshot reviews (build plan 16.1c, ADR 0057): visual checks that failed in a run, with the new screenshot, the
 * baseline and the difference side by side. Authors approve the new look as the baseline, or dismiss the review.
 */
export default async function ScreenshotsPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ status?: string; approved?: string; dismissed?: string }>;
}) {
  const { projectId } = await params;
  const query = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/screenshots`;
  const me = await whoAmI(here, projectId);
  const { project, problem } = await loadProject(projectId, here);
  if (!project) {
    return (
      <Shell me={me} current="projects">
        <p className="crumbs">
          <Link href="/">Projects</Link>
        </p>
        <p className="problem" role="alert">
          {problem}
        </p>
      </Shell>
    );
  }

  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const res = await callApi<{ reviews: ScreenshotReview[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/screenshot-reviews?status=all`, here);
  const all = res.status === 200 ? (res.body as { reviews: ScreenshotReview[] }).reviews : undefined;
  const filter = reviewFilter(query.status);
  const shown = all?.filter((r) => filter === 'all' || r.status === filter) ?? [];
  const mayDecide = can(me, 'flows.write');
  const approved = query.approved ? all?.find((r) => r.id === query.approved) : undefined;
  const dismissed = query.dismissed ? all?.find((r) => r.id === query.dismissed) : undefined;

  return (
    <Shell me={me} project={project} current="screenshots">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / Screenshots
      </p>
      {approved ? (
        <p className="notice" role="status">
          Approved: the screenshot &quot;{approved.name}&quot; of {approved.file} is the baseline now. The next run compares with it.
        </p>
      ) : null}
      {dismissed ? (
        <p className="notice" role="status">
          Dismissed. The baseline of &quot;{dismissed.name}&quot; did not change; a run that still differs opens the review again.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Screenshots</h1>
          <p>
            A web test can check what a page looks like against a baseline screenshot. When the page looks different, or has no baseline yet, the run
            fails and the screenshot waits here. Approve the new look to make it the baseline, or dismiss it and fix the page.
          </p>
        </div>
      </div>
      <nav className="filters" aria-label="Which screenshots">
        {REVIEW_FILTERS.map((f) => {
          const n = all ? (f.value === 'all' ? all.length : all.filter((r) => r.status === f.value).length) : undefined;
          return (
            <a key={f.value} className="fchip" href={f.value === 'open' ? here : `${here}?status=${f.value}`} aria-current={filter === f.value ? 'true' : undefined}>
              {f.label}
              {n !== undefined ? ` (${n})` : ''}
            </a>
          );
        })}
      </nav>
      {!all ? (
        <section className="card">
          <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The screenshot reviews could not be loaded (HTTP ${res.status}).`}</p>
        </section>
      ) : shown.length === 0 ? (
        <section className="card">
          <div className="empty">
            <b>{filter === 'open' ? 'No screenshots waiting for review' : 'No screenshots here'}</b>
            <span>Runs add one when a visual check, expect: {'{ screenshot }'} in a web test, does not match its baseline.</span>
          </div>
        </section>
      ) : (
        shown.map((r) => <Review key={r.id} r={r} project={project.slug} base={base} mayDecide={mayDecide} />)
      )}
    </Shell>
  );
}

function Picture({ label, hint, src, alt, none }: { label: string; hint: string; src: string | undefined; alt: string; none: string }) {
  return (
    <figure className="evidence">
      <figcaption>
        <b>{label}</b> <span className="hint">{hint}</span>
      </figcaption>
      {/* eslint-disable-next-line @next/next/no-img-element -- an inline picture from the API */}
      {src ? <img src={src} alt={alt} /> : <p className="hint">{none}</p>}
    </figure>
  );
}

function Review({ r, project, base, mayDecide }: { r: ScreenshotReview; project: string; base: string; mayDecide: boolean }) {
  const status = reviewStatus(r.status);
  const actions = reviewActions(r.status);
  return (
    <section className="card fix" id={`review-${r.id}`} aria-label={`Screenshot ${r.name} of ${r.file}`} data-testid="screenshot-review">
      <div className="cardhead">
        <div>
          <p className="eyebrow">
            <Link className="mono" href={`${base}/tests/${r.file.split('/').map(encodeURIComponent).join('/')}`}>
              {r.file}
            </Link>{' '}
            · step <span className="mono">{r.stepId}</span> · {r.browser}
          </p>
          <h2>{reviewLine(r)}</h2>
        </div>
        <span className={`pill ${status.tone}`}>{status.label}</span>
      </div>
      <p className="hint chips">
        <span>Seen in {r.seen === 1 ? '1 run' : `${r.seen} runs`}</span>
        {r.lastRunId ? <Link href={`${base}/runs/${encodeURIComponent(r.lastRunId)}`}>Latest run {r.lastRunId.slice(0, 8)}</Link> : null}
        <span>Updated {formatDate(r.updatedAt)}</span>
        {r.decidedBy ? <span>Decided by {r.decidedBy}</span> : null}
      </p>
      <div className="fixpics">
        <Picture label="Baseline" hint="what it should look like" src={pictureSrc(r.pictures.baseline)} alt={`Baseline of ${r.name}`} none="There is no baseline yet." />
        <Picture label="Now" hint="what the run saw" src={pictureSrc(r.pictures.screenshot)} alt={`Screenshot of ${r.name} now`} none="The run kept no screenshot." />
        {r.pictures.difference ? (
          <Picture label="Difference" hint="changes in red" src={pictureSrc(r.pictures.difference)} alt={`Difference for ${r.name}, changes in red`} none="" />
        ) : null}
      </div>
      {mayDecide && (actions.approve || actions.dismiss) ? (
        <>
          {actions.approve ? <p className="hint">{approveHint(r)}</p> : null}
          <ScreenshotActions project={project} review={r.id} approve={actions.approve} dismiss={actions.dismiss} />
        </>
      ) : null}
    </section>
  );
}
