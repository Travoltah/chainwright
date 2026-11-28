/**
 * Per-project token budgets (ADR 0023). A budget is a number of tokens (input plus output) per calendar day or
 * month, in UTC. A call is refused once its project has used its whole budget for the period; the call that
 * crosses the limit is allowed to finish, so a project can end a period slightly over.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const BUDGET_PERIODS = ['day', 'month'] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

export interface Budget {
  tokens: number;
  per: BudgetPeriod;
}

export interface BudgetSettings {
  /** Applies to every project without its own budget, and to calls that name no project. */
  default?: Budget;
  /** Budgets by project slug. */
  projects?: Record<string, Budget>;
  /** Where the limit is changed, for the refusal message, e.g. "deploy/compose/llm-gateway.yaml". */
  file?: string;
}

/** The project a call that names none is counted under. */
export const NO_PROJECT = '-';

/** Tokens used, by `project|period key`. */
export interface UsageStore {
  get(key: string): number;
  add(key: string, tokens: number): Promise<void>;
}

export function memoryUsage(): UsageStore {
  const used = new Map<string, number>();
  return {
    get: (key) => used.get(key) ?? 0,
    add: async (key, tokens) => {
      used.set(key, (used.get(key) ?? 0) + tokens);
    },
  };
}

/** Usage kept in a JSON file, so budgets survive a restart. Writes go through a temporary file. Keeps 13 months. */
export async function fileUsage(path: string): Promise<UsageStore> {
  let used: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      used = Object.fromEntries(Object.entries(parsed).filter((e): e is [string, number] => typeof e[1] === 'number'));
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`The budget usage file ${path} cannot be read (${(e as Error).message}). Fix or delete it; deleting it resets every project's usage.`);
    }
  }
  await mkdir(dirname(path), { recursive: true });
  let writing = Promise.resolve();
  const save = async (): Promise<void> => {
    const oldest = periodKey('month', new Date(Date.now() - 400 * 86_400_000));
    for (const key of Object.keys(used)) if ((key.split('|')[1] ?? '').slice(0, 7) < oldest) delete used[key];
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(used, null, 1));
    await rename(tmp, path);
  };
  return {
    get: (key) => used[key] ?? 0,
    add: (key, tokens) => {
      used[key] = (used[key] ?? 0) + tokens;
      writing = writing.then(save, save);
      return writing;
    },
  };
}

/** `2026-11-27` for a day, `2026-11` for a month, in UTC. */
export function periodKey(per: BudgetPeriod, now: Date): string {
  const iso = now.toISOString();
  return per === 'day' ? iso.slice(0, 10) : iso.slice(0, 7);
}

/** The start of the next period, in UTC. */
export function periodEnd(per: BudgetPeriod, now: Date): Date {
  return per === 'day'
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

const number = (n: number): string => n.toLocaleString('en-US');
const day = (d: Date): string => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export interface Refusal {
  message: string;
  /** Seconds until the budget resets. */
  retryAfter: number;
}

export interface Budgets {
  /** The budget that applies to a project, if any. */
  budgetFor(project: string): Budget | undefined;
  /** A refusal when the project has used its whole budget for the current period; otherwise undefined. */
  check(project: string, now?: Date): Refusal | undefined;
  /** Counts tokens a call used against its project. */
  record(project: string, tokens: number, now?: Date): Promise<void>;
  /** One line per budget, for the startup log. */
  describe(): string[];
  /** Where a project stands in its current period, if it has a budget. */
  status(project: string, now?: Date): BudgetStatus | undefined;
  /** Projects with a budget of their own. */
  named(): string[];
}

export interface BudgetStatus extends Budget {
  /** The current period, e.g. 2026-11 or 2026-11-27. */
  period: string;
  used: number;
  remaining: number;
  /** When the period ends, ISO time. */
  resets: string;
}

export function createBudgets(settings: BudgetSettings, store: UsageStore = memoryUsage()): Budgets {
  const where = settings.file ?? 'the gateway file';
  const budgetFor = (project: string): Budget | undefined => settings.projects?.[project] ?? settings.default;
  const keyOf = (project: string, per: BudgetPeriod, now: Date): string => `${project}|${periodKey(per, now)}`;

  return {
    budgetFor,
    check(project, now = new Date()) {
      const budget = budgetFor(project);
      if (!budget) return undefined;
      const used = store.get(keyOf(project, budget.per, now));
      if (used < budget.tokens) return undefined;
      const resets = periodEnd(budget.per, now);
      const who = project === NO_PROJECT ? 'Calls that name no project have' : `Project ${project} has`;
      const span = budget.per === 'day' ? `today (${day(now)}, UTC)` : `this month (${now.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })})`;
      const setting = settings.projects?.[project]
        ? `budget.projects.${project}.tokens`
        : project === NO_PROJECT
          ? 'budget.default.tokens (or name a project with its own budget)'
          : `budget.default.tokens, or give it its own budget under budget.projects.${project}`;
      return {
        message:
          `Budget reached: ${who} used ${number(used)} of ${number(budget.tokens)} AI tokens ${span}. ` +
          `It resets on ${day(resets)}. To raise the limit, change ${setting} in ${where} on the LLM gateway and restart it.`,
        retryAfter: Math.max(1, Math.ceil((resets.getTime() - now.getTime()) / 1000)),
      };
    },
    async record(project, tokens, now = new Date()) {
      const budget = budgetFor(project);
      if (!budget || tokens <= 0) return;
      await store.add(keyOf(project, budget.per, now), tokens);
    },
    status(project, now = new Date()) {
      const budget = budgetFor(project);
      if (!budget) return undefined;
      const used = store.get(keyOf(project, budget.per, now));
      return {
        ...budget,
        period: periodKey(budget.per, now),
        used,
        remaining: Math.max(0, budget.tokens - used),
        resets: periodEnd(budget.per, now).toISOString(),
      };
    },
    named: () => Object.keys(settings.projects ?? {}),
    describe() {
      const lines: string[] = [];
      if (settings.default) lines.push(`default: ${number(settings.default.tokens)} tokens per ${settings.default.per}`);
      for (const [p, b] of Object.entries(settings.projects ?? {})) lines.push(`${p}: ${number(b.tokens)} tokens per ${b.per}`);
      return lines;
    },
  };
}
