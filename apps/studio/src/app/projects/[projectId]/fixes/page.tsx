import Link from 'next/link';
import { FixActions } from '../../../../components/fixes';
import { Shell } from '../../../../components/Shell';
import { can } from '../../../../lib/access';
import { formatDate } from '../../../../lib/format';
import {
  acceptedLine,
  afterView,
  beforeImage,
  matchPercent,
  PROPOSAL_FILTERS,
  proposalActions,
  proposalFilter,
  proposalLine,
  proposalStatus,
  type HealProposal,
} from '../../../../lib/heal';
import { gitWords } from '../../../../lib/repository';
import { targetWords } from '../../../../lib/runs';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

/**
 * The review queue for proposed fixes (build plan 12.4c, ADR 0048 section 5): what self-healing found when a web
 * element was missing, with the element as it was and the page as it is now. Authors accept or reject each one.
 */
export default async function FixesPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ status?: string; accepted?: string; pr?: string; opened?: string; rejected?: string }>;
}) {
  const { projectId } = await params;
  const query = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/fixes`;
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
  const res = await callApi<{ proposals: HealProposal[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/heal-proposals?status=all`, here);
  const all = res.status === 200 ? (res.body as { proposals: HealProposal[] }).proposals : undefined;
  const filter = proposalFilter(query.status);
  const shown = all?.filter((p) => filter === 'all' || p.status === filter) ?? [];
  const mayDecide = can(me, 'flows.write');
  // What the project's Git host calls a pull request, when it takes its tests from one.
  const request = project.repository ? gitWords(project.repository.provider).request : null;
  const accepted = query.accepted ? all?.find((p) => p.id === query.accepted) : undefined;
  const rejected = query.rejected ? all?.find((p) => p.id === query.rejected) : undefined;
  const pr = query.pr && /^\d+$/.test(query.pr) ? { number: Number(query.pr), opened: query.opened === '1' } : undefined;

  return (
    <Shell me={me} project={project} current="fixes">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / Proposed fixes
      </p>
      {accepted ? (
        <p className="notice" role="status">
          {acceptedLine(accepted, pr, project.repository?.provider)}
        </p>
      ) : null}
      {rejected ? (
        <p className="notice" role="status">
          Rejected {targetWords(rejected.to)} for {rejected.stepId}. It is not proposed again, and runs with &quot;use the likely element&quot; do not use it.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Proposed fixes</h1>
          <p>
            When a button, link or field a web test uses is missing, the run looks for the element it most likely is now. Each fix it finds waits here.
            Accepting one changes only that target in the test{request ? `, as a ${request}` : ''}; rejecting one means it is not proposed again.
          </p>
        </div>
      </div>
      <nav className="filters" aria-label="Which fixes">
        {PROPOSAL_FILTERS.map((f) => {
          const n = all ? (f.value === 'all' ? all.length : all.filter((p) => p.status === f.value).length) : undefined;
          return (
            <a key={f.value} className="fchip" href={f.value === 'proposed' ? here : `${here}?status=${f.value}`} aria-current={filter === f.value ? 'true' : undefined}>
              {f.label}
              {n !== undefined ? ` (${n})` : ''}
            </a>
          );
        })}
      </nav>
      {!all ? (
        <section className="card">
          <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The proposed fixes could not be loaded (HTTP ${res.status}).`}</p>
        </section>
      ) : shown.length === 0 ? (
        <section className="card">
          <div className="empty">
            <b>{filter === 'proposed' ? 'No fixes waiting for review' : 'No fixes here'}</b>
            <span>Runs propose a fix when a web or mobile element their test uses has changed, after the test has passed once.</span>
          </div>
        </section>
      ) : (
        shown.map((p) => <Proposal key={p.id} p={p} project={project.slug} base={base} mayDecide={mayDecide} request={request} />)
      )}
    </Shell>
  );
}

function Proposal({ p, project, base, mayDecide, request }: { p: HealProposal; project: string; base: string; mayDecide: boolean; request: string | null }) {
  const status = proposalStatus(p.status);
  const before = beforeImage(p);
  const after = afterView(p);
  const actions = proposalActions(p.status);
  return (
    <section className="card fix" id={`fix-${p.id}`} aria-label={`Fix for ${p.file}, step ${p.stepId}`} data-testid="proposal">
      <div className="cardhead">
        <div>
          <p className="eyebrow">
            <Link className="mono" href={`${base}/tests/${p.file.split('/').map(encodeURIComponent).join('/')}`}>
              {p.file}
            </Link>{' '}
            · step <span className="mono">{p.stepId}</span>
          </p>
          <h2>{proposalLine(p)}</h2>
        </div>
        <span className={`pill ${status.tone}`}>{status.label}</span>
      </div>
      <p className="hint chips">
        <span>Match {matchPercent(p.score)}</span>
        <span>Found by {p.seen === 1 ? '1 run' : `${p.seen} runs`}</span>
        {p.lastRunId ? (
          <Link href={`${base}/runs/${encodeURIComponent(p.lastRunId)}`}>Latest run {p.lastRunId.slice(0, 8)}</Link>
        ) : null}
        <span>Updated {formatDate(p.updatedAt)}</span>
        {p.decidedBy ? <span>Decided by {p.decidedBy}</span> : null}
      </p>
      <div className="fixpics">
        <figure className="evidence">
          <figcaption>
            <b>Before</b> <span className="hint">{targetWords(p.from)}, in its last passing run</span>
          </figcaption>
          {/* eslint-disable-next-line @next/next/no-img-element -- an inline picture from the API */}
          {before ? <img src={before} alt={`Before: ${targetWords(p.from)}`} /> : <p className="hint">No picture was kept for this element.</p>}
        </figure>
        <figure className="evidence">
          <figcaption>
            <b>After</b> <span className="hint">{p.description} outlined on the page now</span>
            {after?.link ? (
              <a className="hint" href={after.link} target="_blank" rel="noreferrer">
                Open file
              </a>
            ) : null}
          </figcaption>
          {/* eslint-disable-next-line @next/next/no-img-element -- signed links from evidence storage */}
          {after?.image ? <img src={after.image} alt={`After: ${p.description} outlined`} /> : <p className="hint">{after?.missing ?? 'The run kept no screenshot (screenshots are off).'}</p>}
        </figure>
      </div>
      {p.evidence.length > 0 ? (
        <details>
          <summary>What matched</summary>
          <ul className="hint">
            {p.evidence.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {mayDecide && (actions.accept || actions.reject) ? (
        <FixActions project={project} proposal={p.id} accept={actions.accept} reject={actions.reject} request={request} />
      ) : null}
    </section>
  );
}
