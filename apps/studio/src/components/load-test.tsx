'use client';
/** A load test's results on the run page (build plan slice 20.3b, ADR 0063): numbers, thresholds and two charts over time. */
import { axisTicks, millis, type LoadTestSlice, type LoadTestView } from '../lib/runs';
import { LineChart } from './line-chart';

/** Each slice covers 5 seconds; its point sits in the middle. */
const SLICE_S = 5;

const seconds = (s: number): string => (s >= 120 && s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** A chart of the slices over the test. */
function SliceChart({ title, slices, lines, format }: { title: string; slices: LoadTestSlice[]; lines: { name: string; slot: 1 | 2; value: (s: LoadTestSlice) => number }[]; format: (n: number) => string }) {
  const end = (slices.at(-1)?.at ?? 0) + SLICE_S;
  const first = slices[0] as LoadTestSlice;
  const last = slices.at(-1) as LoadTestSlice;
  return (
    <LineChart
      title={title}
      xs={slices.map((s) => s.at + SLICE_S / 2)}
      xEnd={end}
      xTicks={axisTicks(end)
        .filter((t) => t <= end)
        .map((t) => ({ at: t, label: seconds(t) }))}
      pointLabel={(i) => `${seconds(slices[i]?.at ?? 0)} to ${seconds((slices[i]?.at ?? 0) + SLICE_S)}`}
      lines={lines.map((l) => ({ name: l.name, slot: l.slot, values: slices.map(l.value) }))}
      format={format}
      summary={`${title} over ${seconds(end)}: ${lines.map((l) => `${l.name} from ${format(l.value(first))} to ${format(l.value(last))}`).join('; ')}. The table below has every value.`}
    />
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
          <SliceChart
            title="Response times"
            slices={view.slices}
            format={millis}
            lines={[
              { name: 'p50', slot: 1, value: (s) => s.p50 },
              { name: 'p95', slot: 2, value: (s) => s.p95 },
            ]}
          />
          <SliceChart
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
