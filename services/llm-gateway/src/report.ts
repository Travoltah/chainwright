/** The usage report behind the dashboard and `GET /v1/admin/usage` (ADR 0024). */
import { NO_PROJECT, type Budgets, type BudgetStatus } from './budgets.js';
import type { Ledger, LedgerRow } from './ledger.js';
import type { ModelInfo } from './models.js';

export const USAGE_VIEWS = ['today', 'month', '30d'] as const;
export type UsageView = (typeof USAGE_VIEWS)[number];

interface Counts {
  calls: number;
  cachedCalls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cost: number;
}

export interface UsageReport {
  view: UsageView;
  /** First and last day covered, `YYYY-MM-DD` (UTC). */
  from: string;
  to: string;
  totals: Counts & {
    /** Tokens left across projects that have a budget, in each one's current period. Absent with no budgets. */
    remaining?: number;
    /** Sum of those budgets. */
    budgeted?: number;
  };
  projects: (Counts & { project: string; budget?: BudgetStatus })[];
  models: (Counts & { model: string; label: string; priced: boolean })[];
  /** Every day in the range, zeros included. */
  days: { day: string; tokens: number; cost: number; calls: number }[];
  /** True when some tokens went to a model without a price, so the cost is a lower bound. */
  unpricedUse: boolean;
}

const zero = (): Counts => ({ calls: 0, cachedCalls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cost: 0 });

function addRow(c: Counts, r: LedgerRow): void {
  c.calls += r.calls;
  c.cachedCalls += r.cachedCalls;
  c.failedCalls += r.failedCalls;
  c.inputTokens += r.inputTokens;
  c.outputTokens += r.outputTokens;
  c.tokens += r.inputTokens + r.outputTokens;
  c.cost += r.cost;
}

export function rangeOf(view: UsageView, now: Date): { from: string; to: string } {
  const to = now.toISOString().slice(0, 10);
  if (view === 'today') return { from: to, to };
  if (view === 'month') return { from: `${to.slice(0, 7)}-01`, to };
  return { from: new Date(now.getTime() - 29 * 86_400_000).toISOString().slice(0, 10), to };
}

export function usageReport(ledger: Ledger, view: UsageView, now: Date, budgets?: Budgets, models: ModelInfo[] = []): UsageReport {
  const { from, to } = rangeOf(view, now);
  const rows = ledger.rows(from, to);
  const info = new Map(models.map((m) => [m.name, m]));

  const totals = zero();
  const byProject = new Map<string, Counts>();
  const byModel = new Map<string, Counts>();
  const byDay = new Map<string, Counts>();
  for (const r of rows) {
    addRow(totals, r);
    for (const [map, key] of [
      [byProject, r.project],
      [byModel, r.model],
      [byDay, r.day],
    ] as const) {
      const c = map.get(key) ?? zero();
      addRow(c, r);
      map.set(key, c);
    }
  }
  for (const p of budgets?.named() ?? []) if (!byProject.has(p)) byProject.set(p, zero());

  const projects = [...byProject]
    .map(([project, c]) => {
      const budget = budgets?.status(project, now);
      return { project, ...c, ...(budget ? { budget } : {}) };
    })
    .sort((a, b) => b.tokens - a.tokens || a.project.localeCompare(b.project));
  const withBudget = projects.filter((p) => p.budget && p.project !== NO_PROJECT);

  const modelRows = [...byModel]
    .map(([model, c]) => ({ model, label: info.get(model)?.label ?? model, priced: info.get(model)?.price !== undefined, ...c }))
    .sort((a, b) => b.tokens - a.tokens);

  const days: UsageReport['days'] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    const c = byDay.get(day);
    days.push({ day, tokens: c?.tokens ?? 0, cost: c?.cost ?? 0, calls: c?.calls ?? 0 });
  }

  return {
    view,
    from,
    to,
    totals: {
      ...totals,
      ...(withBudget.length > 0
        ? {
            remaining: withBudget.reduce((n, p) => n + (p.budget?.remaining ?? 0), 0),
            budgeted: withBudget.reduce((n, p) => n + (p.budget?.tokens ?? 0), 0),
          }
        : {}),
    },
    projects,
    models: modelRows,
    days,
    unpricedUse: modelRows.some((m) => !m.priced && m.tokens > 0),
  };
}
