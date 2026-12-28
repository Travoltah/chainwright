/**
 * Triage of failed runs as the run page shows it (build plan 12.5c, ADR 0048 section 6): what each failing test's
 * failure most likely is, from a rule or the model. The API stores it a few seconds after the run finishes.
 */
import { isFinished, type RunDetail, type RunStep } from './runs.ts';

export const TRIAGE_CATEGORIES = ['product_bug', 'test_needs_update', 'environment', 'flaky'] as const;
export type TriageCategory = (typeof TRIAGE_CATEGORIES)[number];

/** One failing test's triage, as GET /v1/runs/:id returns it. */
export interface TriageView {
  test: string;
  stepId: string;
  category: TriageCategory | null;
  confidence: number | null;
  summary: string;
  evidence: string[];
  nextStep: string | null;
  source: 'rule' | 'model' | 'none';
  rule: string | null;
}

const CATEGORIES: Record<TriageCategory, { label: string; tone: string }> = {
  product_bug: { label: 'Product bug', tone: 'bad' },
  test_needs_update: { label: 'Test needs updating', tone: 'warn' },
  environment: { label: 'Environment problem', tone: 'muted' },
  flaky: { label: 'Flaky test', tone: 'warn' },
};

/** The category as a pill: its words and tone. */
export function triageCategory(category: TriageCategory | null): { label: string; tone: string } {
  return category ? (CATEGORIES[category] ?? { label: category, tone: '' }) : { label: 'Not classified', tone: '' };
}

/** How sure and where from, in a few words: "86% sure, by the model". */
export function triageSource(t: Pick<TriageView, 'confidence' | 'source'>): string | undefined {
  if (t.source === 'none') return undefined;
  const by = t.source === 'model' ? 'by the model' : 'by a rule';
  return t.confidence === null ? by : `${Math.round(t.confidence * 100)}% sure, ${by}`;
}

/** The triage of the test a step belongs to, when that step is the one triage looked at. */
export function triageForStep(step: Pick<RunStep, 'file' | 'flowId' | 'stepId'>, triage: readonly TriageView[] | null | undefined): TriageView | undefined {
  const test = step.file ?? step.flowId;
  return triage?.find((t) => t.test === test && t.stepId === step.stepId);
}

/** Whether the page should look again soon: the run failed and finished, and triage has not answered yet. */
export function awaitingTriage(run: Pick<RunDetail, 'status'> & { triage?: TriageView[] | null }): boolean {
  return isFinished(run.status) && (run.status === 'failed' || run.status === 'error') && run.triage === null;
}
