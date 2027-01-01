'use client';
/** Starting a run, and the live run view (build plan slice 4.4). */
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useMemo, useRef, useState } from 'react';
import { useFormStatus } from 'react-dom';
import type { FormState } from '../lib/forms';
import { count } from '../lib/format';
import { channelName } from '../lib/flows';
import { gitWords } from '../lib/git-hosts';
import {
  applyEvent,
  describeHeal,
  describeParallelFlows,
  HEAL_CHOICES,
  healedLine,
  describeSelection,
  firstToShow,
  formatDuration,
  groupSteps,
  isFinished,
  mergeRun,
  PARALLEL_CHOICES,
  runStatus,
  showValue,
  stepCounts,
  stepStatus,
  viewEvidence,
  recordingsFor,
  type Evidence,
  type RunDetail,
  type RunEvent,
  type RunStep,
  startedBy,
  defectText,
} from '../lib/runs';
import { LoadTestResults } from './load-test';
import { likelyFixLine, proposalForStep, proposalHref, type HealProposal } from '../lib/heal';
import { reviewForStep, reviewHref, visualLine, type ScreenshotReview } from '../lib/screenshots';
import { awaitingTriage, triageCategory, triageForStep, triageSource, type TriageView } from '../lib/triage';
import { cancelRun, rerunRun, startRun } from '../server/actions';

const initial: FormState = {};

function Submit({ children, busy, className = 'btn primary' }: { children: React.ReactNode; busy: string; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending}>
      {pending ? busy : children}
    </button>
  );
}

/** Starts a run of some tests (or all) against an environment, then opens it. */
export function RunForm({ project, environments, paths = [], tags = [], label, back, many }: { project: string; environments: string[]; paths?: string[]; tags?: string[]; label: string; back: string; many: boolean }) {
  const [state, action] = useActionState(startRun, initial);
  const envError = state.errors?.fields['environment'];
  const pflowsError = state.errors?.fields['parallelFlows'];
  const general = state.errors?.general ?? [];
  if (environments.length === 0) {
    return <p className="hint">Add an environment to this project before running its tests.</p>;
  }
  return (
    <form action={action} className="runform">
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="back" value={back} />
      {paths.map((p) => (
        <input key={p} type="hidden" name="path" value={p} />
      ))}
      {tags.map((t) => (
        <input key={t} type="hidden" name="tag" value={t} />
      ))}
      <label htmlFor="run-env" className="fieldlbl">
        Environment
      </label>
      <select id="run-env" name="environment" defaultValue={environments[0]} aria-invalid={Boolean(envError)}>
        {environments.map((e) => (
          <option key={e} value={e}>
            {e}
          </option>
        ))}
      </select>
      {many ? (
        <>
          <label htmlFor="run-pflows" className="fieldlbl">
            Tests at the same time
          </label>
          <select id="run-pflows" name="parallelFlows" defaultValue="1" aria-invalid={Boolean(pflowsError)} title="Run several tests together only when they do not share test data.">
            {PARALLEL_CHOICES.map((n) => (
              <option key={n} value={n}>
                {n === 1 ? '1 (one after another)' : n}
              </option>
            ))}
          </select>
          <label className="check">
            <input type="checkbox" name="failFast" /> Stop at the first failed test
          </label>
        </>
      ) : null}
      <label htmlFor="run-heal" className="fieldlbl">
        If an element is missing
      </label>
      <select id="run-heal" name="heal" defaultValue="" title="What the run does when a button, link or field it uses has changed on the page.">
        {HEAL_CHOICES.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
      <Submit busy="Starting…">{label}</Submit>
      {envError ? <span className="err">{envError}</span> : null}
      {pflowsError ? <span className="err">{pflowsError}</span> : null}
      {general.map((m) => (
        <span key={m} className="err" role="alert">
          {m}
        </span>
      ))}
    </form>
  );
}

/** Starts the run again with the same tests, environment and seed (build plan 11.5b). */
function RerunRun({ project, runId }: { project: string; runId: string }) {
  const [state, action] = useActionState(rerunRun, initial);
  return (
    <form action={action}>
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="runId" value={runId} />
      <Submit className="btn" busy="Starting…">
        Run again with the same values
      </Submit>
      {state.errors?.general.map((m) => (
        <p key={m} className="err" role="alert">
          {m}
        </p>
      ))}
    </form>
  );
}

function CancelRun({ project, runId }: { project: string; runId: string }) {
  const [state, action] = useActionState(cancelRun, initial);
  return (
    <form action={action}>
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="runId" value={runId} />
      <Submit className="btn danger" busy="Cancelling…">
        Cancel run
      </Submit>
      {state.errors?.general.map((m) => (
        <p key={m} className="err" role="alert">
          {m}
        </p>
      ))}
    </form>
  );
}

const EVENTS = ['run:queued', 'run:started', 'step:start', 'step:end', 'run:finished'] as const;

function EvidenceFigure({ evidence }: { evidence: Evidence }) {
  const v = viewEvidence(evidence);
  return (
    <figure className="evidence">
      <figcaption>
        <b>{v.label}</b> <span className="hint">{v.kind}</span>
        {v.link ? (
          <a className="hint" href={v.link} target="_blank" rel="noreferrer">
            {v.kind === 'trace' ? 'Download trace' : 'Open file'}
          </a>
        ) : null}
      </figcaption>
      {v.image ? (
        // eslint-disable-next-line @next/next/no-img-element -- signed links from evidence storage
        <img src={v.image} alt={`Screenshot: ${v.label}`} loading="lazy" />
      ) : null}
      {v.video ? <video src={v.video} controls preload="metadata" aria-label={`Video: ${v.label}`} /> : null}
      {v.conversation ? (
        <ol className="ussd" aria-label={v.conversation.heading}>
          {v.conversation.turns.map((t, i) => (
            <li key={i} className={`turn-${t.from}`}>
              {t.from === 'note' ? null : <span className="turn-who">{t.from === 'phone' ? (i === 0 ? 'Dialled' : 'Replied') : 'Screen'}</span>}
              <span className="turn-said">{t.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {v.actions ? (
        <ol className="actions" aria-label={v.label}>
          {v.actions.map((a, i) => (
            <li key={i} className={`action-${a.status}`}>
              {a.status === 'note' ? null : <span className="action-mark" aria-label={a.status === 'passed' ? 'Passed' : 'Failed'}>{a.status === 'passed' ? '✓' : '✗'}</span>}
              <span>{a.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {v.loadTest ? <LoadTestResults view={v.loadTest} /> : null}
      {v.text !== undefined ? <pre className="code">{v.text}</pre> : null}
      {v.note ? <p className="hint">{v.note}</p> : null}
      {v.missing ? <p className="hint">{v.missing}</p> : null}
    </figure>
  );
}

/** What a failing test's failure most likely is (12.5c). */
function TriageNote({ triage, test }: { triage: TriageView; test?: string }) {
  const category = triageCategory(triage.category);
  const source = triageSource(triage);
  return (
    <section className="triage" aria-label="Triage" data-testid="triage">
      <p>
        <span className={`pill ${category.tone}`}>{category.label}</span> {source ? <span className="hint">{source}</span> : null}
        {test ? (
          <>
            {' '}
            <span className="hint mono">{test}</span>
          </>
        ) : null}
      </p>
      <p>{triage.summary}</p>
      {triage.evidence.length > 0 && triage.category ? (
        <ul className="hint">
          {triage.evidence.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
      {triage.nextStep ? (
        <p>
          <strong>Next step:</strong> {triage.nextStep}
        </p>
      ) : null}
    </section>
  );
}

function StepDetail({
  step,
  recordings,
  project,
  proposals,
  reviews,
  triage,
}: {
  step: RunStep;
  recordings: Evidence[];
  project: string;
  proposals: readonly HealProposal[];
  reviews: readonly ScreenshotReview[];
  triage: readonly TriageView[] | null | undefined;
}) {
  const status = stepStatus(step.status);
  const triaged = triageForStep(step, triage);
  const proposal = proposalForStep(step, proposals);
  const review = proposal ? (
    <>
      {' '}
      <a href={proposalHref(project, proposal.id)}>Review the proposed fix</a>
    </>
  ) : null;
  const shot = reviewForStep(step, reviews);
  const values = Object.entries(step.extracted);
  return (
    <div className="stack wide">
      <div className="cardhead">
        <div>
          <p className="eyebrow">
            {step.phase === 'setup' ? 'Before the test' : step.phase === 'teardown' ? 'Afterwards' : 'Step'} · <span className="mono">{step.stepId}</span>
          </p>
          <h2>{step.label ?? step.stepId}</h2>
        </div>
        <span className={`pill ${status.tone}`}>{status.label}</span>
      </div>
      <p className="hint chips">
        <span className={`ch ${step.channel}`}>{channelName(step.channel)}</span>
        {step.status !== 'running' ? <span>{formatDuration(step.durationMs)}</span> : <span>Running now…</span>}
        {step.attempts > 1 ? <span>{step.attempts} attempts</span> : null}
        {step.rowLabel ? <span>Data row: {step.rowLabel}</span> : step.row !== null ? <span>Data row {step.row}</span> : null}
      </p>
      {step.message ? (
        <p className={step.status === 'passed' ? 'notice' : 'problem'} role={step.status === 'passed' ? undefined : 'alert'}>
          {step.message}
        </p>
      ) : null}
      {healedLine(step) ? (
        <p className="notice" data-testid="healed">
          <strong>Healed.</strong> {healedLine(step)} The flow file is unchanged; the next run uses its target again until the fix is made.
          {review}
        </p>
      ) : null}
      {triaged ? <TriageNote triage={triaged} /> : null}
      {likelyFixLine(step) ? (
        <p className="notice" data-testid="likely-fix">
          <strong>Likely fix.</strong> {likelyFixLine(step)}
          {review}
        </p>
      ) : null}
      {visualLine(step) ? (
        <p className="notice" data-testid="visual-check">
          <strong>Screenshot.</strong> {visualLine(step)} Approve the new look to make it the baseline, or fix the page.{' '}
          {/* A review opened after this page loaded is still on the Screenshots page. */}
          <a href={shot ? reviewHref(project, shot.id) : `/projects/${encodeURIComponent(project)}/screenshots`}>Review the screenshot</a>
        </p>
      ) : null}
      {step.assertions.length > 0 ? (
        <section aria-label="Checks">
          <h3 className="phase">Checks</h3>
          <div className="tblwrap">
            <table>
              <thead>
                <tr>
                  <th>Check</th>
                  <th>Expected</th>
                  <th>Actual</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {step.assertions.map((a, i) => (
                  <tr key={i}>
                    <td className="mono">{a.path}</td>
                    <td className="mono wrap-any">{showValue(a.expected)}</td>
                    <td className="mono wrap-any">{showValue(a.actual)}</td>
                    <td>
                      <span className={`pill ${a.pass ? 'good' : 'bad'}`} title={a.message}>
                        {a.pass ? 'Passed' : 'Failed'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      {values.length > 0 ? (
        <section aria-label="Saved values">
          <h3 className="phase">Saved for later steps</h3>
          <dl className="kv">
            {values.map(([k, v]) => (
              <div className="kvrow" key={k}>
                <dt className="mono">{k}</dt>
                <dd className="mono">{showValue(v)}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
      <section aria-label="Evidence">
        <h3 className="phase">Evidence</h3>
        {step.status === 'running' ? (
          <p className="hint">Evidence appears when the step finishes.</p>
        ) : step.evidence.length === 0 ? (
          <p className="hint">This step kept no evidence.</p>
        ) : (
          <div className="stack">
            {step.evidence.map((e, i) => (
              <EvidenceFigure evidence={e} key={i} />
            ))}
          </div>
        )}
      </section>
      {recordings.length > 0 ? (
        <section aria-label="Browser recording">
          <h3 className="phase">Browser recording of this test{step.row !== null ? ' (this data row)' : ''}</h3>
          <div className="stack">
            {recordings.map((e, i) => (
              <EvidenceFigure evidence={e} key={i} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/** The run page: a timeline that updates live, the chosen step, and a summary. */
export function RunView({
  start,
  project,
  canCancel,
  canRerun = false,
  proposals = [],
  reviews = [],
}: {
  start: RunDetail;
  project: string;
  canCancel: boolean;
  canRerun?: boolean;
  /** The project's proposed fixes, so a step links to the one its heal candidate became (12.4c). */
  proposals?: readonly HealProposal[];
  /** The project's screenshot reviews, so a step links to the one its failed visual check opened (16.1c). */
  reviews?: readonly ScreenshotReview[];
}) {
  const router = useRouter();
  const [run, setRun] = useState(start);
  const [chosen, setChosen] = useState<number | null>(() => firstToShow(start));
  const [live, setLive] = useState<'on' | 'off' | 'lost'>(isFinished(start.status) ? 'off' : 'on');
  const picked = useRef(false);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // New data from the server (after router.refresh) merges with what live events already showed.
  useEffect(() => setRun((prev) => mergeRun(start, prev)), [start]);

  useEffect(() => {
    if (isFinished(start.status)) return;
    const source = new EventSource(`/stream/runs/${encodeURIComponent(start.id)}`);
    const refreshSoon = () => {
      if (refreshTimer.current) return;
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = null;
        router.refresh();
      }, 800);
    };
    const handlers = EVENTS.map((type) => {
      const handler = (msg: MessageEvent<string>) => {
        const event = { type, data: JSON.parse(msg.data) } as RunEvent;
        setRun((prev) => applyEvent(prev, event));
        if (event.type === 'step:start' && !picked.current) setChosen(event.data.position);
        if (event.type === 'step:end') refreshSoon();
        if (event.type === 'run:finished') {
          source.close();
          setLive('off');
          router.refresh();
        }
      };
      source.addEventListener(type, handler as EventListener);
      return [type, handler] as const;
    });
    source.onopen = () => setLive('on');
    source.onerror = () => {
      // The browser reconnects by itself; after a closed stream (sign-in ended) it gives up.
      if (source.readyState === EventSource.CLOSED) setLive('lost');
    };
    return () => {
      handlers.forEach(([type, handler]) => source.removeEventListener(type, handler as EventListener));
      source.close();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [start.id, start.status, router]);

  // Triage comes a few seconds after a failed run finishes: look again until it is there, for up to two minutes.
  const waitingSince = useRef<number | null>(null);
  const waiting = awaitingTriage(run);
  useEffect(() => {
    if (!waiting) return;
    waitingSince.current ??= Date.now();
    if (Date.now() - waitingSince.current > 120_000) return;
    const timer = setTimeout(() => router.refresh(), 2_000);
    return () => clearTimeout(timer);
  }, [waiting, start, router]);

  const groups = useMemo(() => groupSteps(run.steps), [run.steps]);
  const counts = stepCounts(run);
  const status = runStatus(run.status);
  const step = run.steps.find((s) => s.position === chosen);
  const finished = isFinished(run.status);
  const done = counts.passed + counts.failed + counts.skipped;
  const duration = run.startedAt ? (run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) - Date.parse(run.startedAt) : 0;

  return (
    <div className="runlayout">
      <section className="card" aria-label="Steps">
        <div className="cardhead">
          <h2>Steps</h2>
          {live === 'on' ? (
            <span className="pill accent" role="status">
              <span className="dot" aria-hidden="true" /> Live
            </span>
          ) : live === 'lost' ? (
            <span className="pill warn" role="status">
              Live updates stopped. Reload the page.
            </span>
          ) : null}
        </div>
        {run.steps.length === 0 ? (
          <p className="hint">{finished ? 'No steps ran.' : 'Waiting for the first step…'}</p>
        ) : (
          groups.map((g) => (
            <div key={g.key} className="stack">
              <p className="phase wrap-any">{g.file ?? g.flowId}</p>
              {g.rows.map((r) => (
                <div key={String(r.row)} className="stack">
                  {r.row !== null ? <p className="hint">Data row {r.rowLabel ?? r.row}</p> : null}
                  <ol className="tl">
                    {r.steps.map((s) => {
                      const st = stepStatus(s.status);
                      return (
                        <li key={s.position}>
                          <button
                            type="button"
                            aria-current={s.position === chosen ? 'true' : undefined}
                            onClick={() => {
                              picked.current = true;
                              setChosen(s.position);
                            }}
                          >
                            <span className={`sym ${st.tone}`} aria-label={st.label}>
                              {st.symbol}
                            </span>
                            <span className={`ch ${s.channel}`}>{channelName(s.channel)}</span>
                            <span className="t">{s.label ?? s.stepId}</span>
                            {s.status === 'passed' && s.heal?.used ? (
                              <span className="pill warn" title={healedLine(s)}>
                                Healed
                              </span>
                            ) : null}
                            <span className="d">{s.status === 'running' ? '…' : formatDuration(s.durationMs)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              ))}
            </div>
          ))
        )}
      </section>

      <section className="card" aria-label="Step details">
        {step ? <StepDetail step={step} recordings={recordingsFor(run, step)} project={project} proposals={proposals} reviews={reviews} triage={run.triage} /> : <p className="hint">Choose a step to see what happened.</p>}
      </section>

      <aside className="card summary" aria-label="Run summary">
        <span className={`pill ${status.tone} big`}>{status.label}</span>
        {!finished ? (
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={counts.total || 1} aria-valuenow={done} aria-label="Steps finished">
            <i style={{ width: `${counts.total ? Math.round((done / counts.total) * 100) : 0}%` }} />
          </div>
        ) : null}
        <dl className="ctx">
          <div>
            <dt>Steps</dt>
            <dd>
              {counts.passed} passed{counts.failed ? `, ${counts.failed} failed` : ''}
              {counts.healed ? ` (${counts.healed} healed)` : ''}
              {counts.skipped ? `, ${counts.skipped} skipped` : ''}
              {counts.running ? `, ${counts.running} running` : ''}
            </dd>
          </div>
          <div>
            <dt>Environment</dt>
            <dd className="mono">{run.environment ?? '–'}</dd>
          </div>
          <div>
            <dt>Tests</dt>
            <dd className="wrap-any">{describeSelection(run.selection)}</dd>
            {describeParallelFlows(run.selection) ? <dd className="hint">{describeParallelFlows(run.selection)}</dd> : null}
            {describeHeal(run.selection) ? <dd className="hint">{describeHeal(run.selection)}</dd> : null}
          </div>
          <div>
            <dt>Started by</dt>
            <dd className="wrap-any">{startedBy(run)}</dd>
            {run.pullRequest ? (
              <>
                <dt>{run.pullRequest.provider === 'gitlab' ? 'Merge request' : 'Pull request'}</dt>
                <dd className="wrap-any">
                  <a href={run.pullRequest.url} target="_blank" rel="noreferrer">
                    {gitWords(run.pullRequest.provider).mark}
                    {run.pullRequest.number} {run.pullRequest.title}
                  </a>{' '}
                  <span className="hint">
                    in {run.pullRequest.repository}, commit <span className="mono">{run.pullRequest.commit.slice(0, 7)}</span>
                  </span>
                </dd>
              </>
            ) : null}
          </div>
          {run.selection.seed ? (
            <div>
              <dt>Seed</dt>
              <dd className="mono" data-testid="seed">
                {run.selection.seed}
              </dd>
              <dd className="hint">Generated values repeat in a run with the same seed.</dd>
            </div>
          ) : null}
          <div>
            <dt>Duration</dt>
            <dd>{run.startedAt ? formatDuration(Math.max(0, duration)) : 'Not started'}</dd>
          </div>
        </dl>
        {run.message ? <p className="problem">{run.message}</p> : null}
        {waiting ? (
          <p className="hint" data-testid="triage-waiting">
            Working out why it failed…
          </p>
        ) : run.triage && run.triage.length > 0 ? (
          <div className="stack" aria-label="Why tests failed">
            <b>Why it failed</b>
            {run.triage.map((t) => (
              <TriageNote key={t.test} triage={t} test={t.test} />
            ))}
          </div>
        ) : null}
        {run.defects && run.defects.length > 0 ? (
          <div className="defects" aria-label="Jira issues">
            <b>Jira</b>
            <ul>
              {run.defects.map((d) => (
                <li key={d.test} className={d.state === 'failed' ? 'problem' : undefined}>
                  {d.state === 'filed' && d.url && d.issueKey ? (
                    <>
                      <a href={d.url} target="_blank" rel="noreferrer">
                        {d.issueKey}
                      </a>{' '}
                      <span className="hint">
                        {d.commented ? 'this failure was added to the open issue for' : 'filed for'} <span className="mono">{d.test}</span>
                      </span>
                    </>
                  ) : (
                    defectText(d)
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {run.summary?.problems && run.summary.problems.length > 0 ? (
          <div className="problem">
            <b>{count(run.summary.problems.length, 'file')} could not run</b>
            <ul>
              {run.summary.problems.map((p) => (
                <li key={p.file}>
                  <span className="mono">{p.file}</span>: {p.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {run.summary?.notRun && run.summary.notRun.length > 0 ? <p className="hint">{count(run.summary.notRun.length, 'test')} not run.</p> : null}
        <div className="actions">
          {finished && run.status !== 'error' ? (
            <a className="btn" href={`/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(run.id)}/junit`}>
              Download JUnit report
            </a>
          ) : null}
          {!finished && canCancel ? <CancelRun project={project} runId={run.id} /> : null}
          {finished && canRerun ? <RerunRun project={project} runId={run.id} /> : null}
        </div>
      </aside>
    </div>
  );
}
