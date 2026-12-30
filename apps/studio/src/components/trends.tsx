'use client';
/** The Trends page's chart (build plan 21.3): the project's pass rate by day, with a table of every day. */
import { percent } from '../lib/dashboard';
import { shortDay, type ProjectDay } from '../lib/trends';
import { LineChart } from './line-chart';

const DAY_MS = 86_400_000;

/** The pass rate of every test's results, by day, over the period; days with no results are left out. */
export function PassRateChart({ days, period, today }: { days: ProjectDay[]; period: number; today: string }) {
  const start = Date.parse(`${today}T00:00:00Z`) - (period - 1) * DAY_MS;
  const dayAt = (offset: number): string => new Date(start + offset * DAY_MS).toISOString().slice(0, 10);
  // About five labels across the period, from its first day.
  const step = Math.max(1, Math.ceil(period / 5));
  const ticks = Array.from({ length: Math.ceil(period / step) }, (_, i) => i * step).map((o) => ({ at: o + 0.5, label: shortDay(dayAt(o)) }));
  const lowest = days.reduce<ProjectDay | undefined>((low, d) => (low === undefined || d.passRate < low.passRate ? d : low), undefined);
  return (
    <>
      <LineChart
        title="Pass rate by day"
        xs={days.map((d) => d.offset + 0.5)}
        xEnd={period}
        xTicks={ticks}
        yTicks={[0, 0.25, 0.5, 0.75, 1]}
        format={percent}
        pointLabel={(i) => {
          const d = days[i] as ProjectDay;
          return `${shortDay(d.day)}: ${d.passed} of ${d.results} results passed`;
        }}
        lines={[{ name: 'Passed', slot: 1, values: days.map((d) => d.passRate) }]}
        summary={`Pass rate by day over the last ${period} days, on ${days.length} days with results${lowest ? `; lowest ${percent(lowest.passRate)} on ${shortDay(lowest.day)}` : ''}. The table below has every day.`}
      />
      <details className="adv">
        <summary>Show as a table</summary>
        <div className="table-wrap">
          <table aria-label="Pass rate by day">
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Results</th>
                <th scope="col">Passed</th>
                <th scope="col">Pass rate</th>
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.day}>
                  <td>{shortDay(d.day)}</td>
                  <td>{d.results}</td>
                  <td>{d.passed}</td>
                  <td>{percent(d.passRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}
