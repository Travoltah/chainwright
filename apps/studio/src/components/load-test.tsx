'use client';
/** A load test's results on the run page (build plan slice 20.3b, ADR 0063): numbers, thresholds and two charts over time. */
import { useState, type PointerEvent } from 'react';
import { axisTicks, millis, type LoadTestSlice, type LoadTestView } from '../lib/runs';

interface Line {
  name: string;
  /** Series slot: 1 or 2 (colours in globals.css, checked for colour-blind readers on both themes). */
  slot: 1 | 2;
  value: (s: LoadTestSlice) => number;
}

const W = 640;
const H = 210;
const M = { top: 12, right: 92, bottom: 28, left: 64 };
const PLOT_W = W - M.left - M.right;
const PLOT_H = H - M.top - M.bottom;
/** Each slice covers 5 seconds; its point sits in the middle. */
const SLICE_S = 5;

const seconds = (s: number): string => (s >= 120 && s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** A line chart of the slices: one y axis, a crosshair and tooltip on hover, the lines named at their ends. */
function LineChart({ title, slices, lines, format }: { title: string; slices: LoadTestSlice[]; lines: Line[]; format: (n: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const end = (slices.at(-1)?.at ?? 0) + SLICE_S;
  const xTicks = axisTicks(end).filter((t) => t <= end);
  const yTicks = axisTicks(Math.max(...slices.flatMap((s) => lines.map((l) => l.value(s)))));
  const yMax = yTicks.at(-1) ?? 1;
  const x = (at: number): number => M.left + ((at + SLICE_S / 2) / end) * PLOT_W;
  const xAxis = (t: number): number => M.left + (t / end) * PLOT_W;
  const y = (v: number): number => M.top + PLOT_H - (v / yMax) * PLOT_H;
  const dots = slices.length <= 2;

  // Names at the line ends, nudged apart when they would overlap.
  const ends = lines.map((l) => ({ line: l, y: y(l.value(slices.at(-1) as LoadTestSlice)) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) {
    const prev = ends[i - 1] as (typeof ends)[number];
    const cur = ends[i] as (typeof ends)[number];
    if (cur.y - prev.y < 14) cur.y = prev.y + 14;
  }

  const onMove = (e: PointerEvent<SVGSVGElement>): void => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - box.left) / box.width) * W;
    let best = 0;
    slices.forEach((s, i) => {
      if (Math.abs(x(s.at) - at) < Math.abs(x((slices[best] as LoadTestSlice).at) - at)) best = i;
    });
    setHover(best);
  };
  const shown = hover === null ? undefined : slices[hover];

  return (
    <figure className="chart">
      <figcaption>
        <b>{title}</b>
        <span className="chart-legend">
          {lines.map((l) => (
            <span key={l.name}>
              <i className={`swatch s${l.slot}`} aria-hidden="true" />
              {l.name}
            </span>
          ))}
        </span>
      </figcaption>
      <div className="chart-plot">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`${title} over ${seconds(end)}: ${lines.map((l) => `${l.name} from ${format(l.value(slices[0] as LoadTestSlice))} to ${format(l.value(slices.at(-1) as LoadTestSlice))}`).join('; ')}. The table below has every value.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        >
          {yTicks.map((t) => (
            <g key={t}>
              <line className="grid" x1={M.left} x2={M.left + PLOT_W} y1={y(t)} y2={y(t)} />
              <text className="tick" x={M.left - 8} y={y(t)} textAnchor="end" dominantBaseline="middle">
                {format(t)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} className="tick" x={xAxis(t)} y={H - 8} textAnchor="middle">
              {seconds(t)}
            </text>
          ))}
          {lines.map((l) => (
            <g key={l.name} className={`series s${l.slot}`}>
              <polyline points={slices.map((s) => `${x(s.at)},${y(l.value(s))}`).join(' ')} />
              {dots ? slices.map((s) => <circle key={s.at} cx={x(s.at)} cy={y(l.value(s))} r={4} />) : null}
            </g>
          ))}
          {ends.map((e) => (
            <text key={e.line.name} className="end-label" x={M.left + PLOT_W + 8} y={e.y} dominantBaseline="middle">
              {e.line.name}
            </text>
          ))}
          {shown ? (
            <g className="crosshair">
              <line x1={x(shown.at)} x2={x(shown.at)} y1={M.top} y2={M.top + PLOT_H} />
              {lines.map((l) => (
                <circle key={l.name} className={`series s${l.slot}`} cx={x(shown.at)} cy={y(l.value(shown))} r={5} />
              ))}
            </g>
          ) : null}
          <rect className="hit" x={M.left} y={M.top} width={PLOT_W} height={PLOT_H} />
        </svg>
        {shown ? (
          <div className="chart-tip" style={{ left: `${Math.min(84, Math.max(16, (x(shown.at) / W) * 100))}%` }} role="status">
            <b>
              {seconds(shown.at)} to {seconds(shown.at + SLICE_S)}
            </b>
            {lines.map((l) => (
              <span key={l.name}>
                <i className={`swatch s${l.slot}`} aria-hidden="true" />
                {l.name} <b>{format(l.value(shown))}</b>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </figure>
  );
}

const perSecond = (n: number): string => `${Math.round(n * 10) / 10}/s`;

/** The results of one load test step. */
export function LoadTestResults({ view }: { view: LoadTestView }) {
  return (
    <section className="load-test" aria-label="Load test results">
      <p>{view.heading}</p>
      <dl className="stats compact">
        {view.numbers.map((n) => (
          <div className="stat" key={n.label}>
            <dt className="stat-label">{n.label}</dt>
            <dd>
              <b>{n.value}</b>
            </dd>
          </div>
        ))}
      </dl>
      {view.thresholds.length ? (
        <ol className="actions" aria-label="Thresholds">
          {view.thresholds.map((t) => (
            <li key={t.name} className={t.passed ? 'action-passed' : 'action-failed'}>
              <span className="action-mark" aria-label={t.passed ? 'Met' : 'Missed'}>
                {t.passed ? '✓' : '✗'}
              </span>
              <span>
                {t.name} {t.limit}: measured {t.actual}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {view.slices.length ? (
        <>
          <LineChart
            title="Response times"
            slices={view.slices}
            format={millis}
            lines={[
              { name: 'p50', slot: 1, value: (s) => s.p50 },
              { name: 'p95', slot: 2, value: (s) => s.p95 },
            ]}
          />
          <LineChart
            title="Requests a second"
            slices={view.slices}
            format={perSecond}
            lines={[
              { name: 'all', slot: 1, value: (s) => s.throughput },
              { name: 'failed', slot: 2, value: (s) => s.failedPerSecond },
            ]}
          />
          <details className="adv">
            <summary>Show as a table</summary>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">From</th>
                    <th scope="col">Requests</th>
                    <th scope="col">Failed</th>
                    <th scope="col">A second</th>
                    <th scope="col">p50</th>
                    <th scope="col">p95</th>
                    <th scope="col">Slowest</th>
                  </tr>
                </thead>
                <tbody>
                  {view.slices.map((s) => (
                    <tr key={s.at}>
                      <td>{seconds(s.at)}</td>
                      <td>{s.requests}</td>
                      <td>{s.failed}</td>
                      <td>{s.throughput}</td>
                      <td>{millis(s.p50)}</td>
                      <td>{millis(s.p95)}</td>
                      <td>{millis(s.max)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      ) : null}
    </section>
  );
}
