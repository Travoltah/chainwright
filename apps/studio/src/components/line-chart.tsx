'use client';
/**
 * The studio's line chart (load test results, 20.3b; trends, 21.3): one y axis, thin lines, a crosshair and tooltip
 * on hover, and with two lines a legend and their names at the line ends. Series colours are in globals.css (`.chart`),
 * checked for colour-blind readers on both themes; every chart has a table of its values beside it.
 */
import { useState, type PointerEvent } from 'react';
import { axisTicks } from '../lib/runs';

export interface ChartLine {
  name: string;
  /** Series slot: 1 or 2. */
  slot: 1 | 2;
  /** One value for each point. */
  values: number[];
}

export interface LineChartProps {
  title: string;
  /** Where each point sits on the x axis, from 0 to `xEnd`. */
  xs: number[];
  xEnd: number;
  /** The x axis labels: where, and the words. */
  xTicks: { at: number; label: string }[];
  /** The tooltip heading of point i. */
  pointLabel: (i: number) => string;
  lines: ChartLine[];
  format: (n: number) => string;
  /** The y axis ticks; default: round steps from 0 to just above the largest value. */
  yTicks?: number[];
  /** What the chart shows, for screen readers. */
  summary: string;
}

const W = 640;
const H = 210;

export function LineChart({ title, xs, xEnd, xTicks, pointLabel, lines, format, yTicks: fixed, summary }: LineChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  const named = lines.length > 1;
  const M = { top: 12, right: named ? 92 : 24, bottom: 28, left: 64 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const yTicks = fixed ?? axisTicks(Math.max(0, ...lines.flatMap((l) => l.values)));
  const yMax = yTicks.at(-1) || 1;
  const x = (at: number): number => M.left + (at / (xEnd || 1)) * plotW;
  const y = (v: number): number => M.top + plotH - (v / yMax) * plotH;
  const dots = xs.length <= 2;
  const last = xs.length - 1;

  // Names at the line ends, nudged apart when they would overlap.
  const ends = named ? lines.map((l) => ({ line: l, y: y(l.values[last] ?? 0) })).sort((a, b) => a.y - b.y) : [];
  for (let i = 1; i < ends.length; i++) {
    const prev = ends[i - 1] as (typeof ends)[number];
    const cur = ends[i] as (typeof ends)[number];
    if (cur.y - prev.y < 14) cur.y = prev.y + 14;
  }

  const onMove = (e: PointerEvent<SVGSVGElement>): void => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - box.left) / box.width) * W;
    let best = 0;
    xs.forEach((v, i) => {
      if (Math.abs(x(v) - at) < Math.abs(x(xs[best] ?? 0) - at)) best = i;
    });
    setHover(best);
  };

  return (
    <figure className="chart">
      <figcaption>
        <b>{title}</b>
        {named ? (
          <span className="chart-legend">
            {lines.map((l) => (
              <span key={l.name}>
                <i className={`swatch s${l.slot}`} aria-hidden="true" />
                {l.name}
              </span>
            ))}
          </span>
        ) : null}
      </figcaption>
      <div className="chart-plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
          {yTicks.map((t) => (
            <g key={t}>
              <line className="grid" x1={M.left} x2={M.left + plotW} y1={y(t)} y2={y(t)} />
              <text className="tick" x={M.left - 8} y={y(t)} textAnchor="end" dominantBaseline="middle">
                {format(t)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t.at} className="tick" x={x(t.at)} y={H - 8} textAnchor="middle">
              {t.label}
            </text>
          ))}
          {lines.map((l) => (
            <g key={l.name} className={`series s${l.slot}`}>
              <polyline points={xs.map((v, i) => `${x(v)},${y(l.values[i] ?? 0)}`).join(' ')} />
              {dots ? xs.map((v, i) => <circle key={i} cx={x(v)} cy={y(l.values[i] ?? 0)} r={4} />) : null}
            </g>
          ))}
          {ends.map((e) => (
            <text key={e.line.name} className="end-label" x={M.left + plotW + 8} y={e.y} dominantBaseline="middle">
              {e.line.name}
            </text>
          ))}
          {hover !== null ? (
            <g className="crosshair">
              <line x1={x(xs[hover] ?? 0)} x2={x(xs[hover] ?? 0)} y1={M.top} y2={M.top + plotH} />
              {lines.map((l) => (
                <circle key={l.name} className={`series s${l.slot}`} cx={x(xs[hover] ?? 0)} cy={y(l.values[hover] ?? 0)} r={5} />
              ))}
            </g>
          ) : null}
          <rect className="hit" x={M.left} y={M.top} width={plotW} height={plotH} />
        </svg>
        {hover !== null ? (
          <div className="chart-tip" style={{ left: `${Math.min(84, Math.max(16, (x(xs[hover] ?? 0) / W) * 100))}%` }} role="status">
            <b>{pointLabel(hover)}</b>
            {lines.map((l) => (
              <span key={l.name}>
                {named ? <i className={`swatch s${l.slot}`} aria-hidden="true" /> : null}
                {l.name} <b>{format(l.values[hover] ?? 0)}</b>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </figure>
  );
}
