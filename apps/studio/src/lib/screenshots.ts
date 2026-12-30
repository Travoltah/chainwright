/**
 * Screenshot reviews, as the studio shows them (build plan 16.1c, ADR 0057): visual checks that failed in a run, with
 * the new screenshot, the baseline and the difference. The API stores and decides them; these helpers describe them.
 */
import type { RunStep } from './runs.ts';

export const REVIEW_STATUSES = ['open', 'approved', 'dismissed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export interface ScreenshotReview {
  id: string;
  file: string;
  flowId: string;
  stepId: string;
  name: string;
  browser: string;
  outcome: 'missing' | 'changed';
  ratio: number | null;
  status: ReviewStatus;
  seen: number;
  firstRunId: string | null;
  lastRunId: string | null;
  /** PNGs, base64. */
  pictures: { screenshot: string; baseline: string | null; difference: string | null };
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The filters the page offers, first the default. */
export const REVIEW_FILTERS: { value: ReviewStatus | 'all'; label: string }[] = [
  { value: 'open', label: 'Waiting for review' },
  { value: 'approved', label: 'Approved' },
  { value: 'dismissed', label: 'Dismissed' },
  { value: 'all', label: 'All' },
];

/** The filter for a `?status=` value; anything unknown is the default. */
export function reviewFilter(value: string | undefined): ReviewStatus | 'all' {
  return REVIEW_FILTERS.find((f) => f.value === value)?.value ?? 'open';
}

const PILLS: Record<ReviewStatus, { label: string; tone: string }> = {
  open: { label: 'Waiting for review', tone: 'warn' },
  approved: { label: 'Approved', tone: 'good' },
  dismissed: { label: 'Dismissed', tone: '' },
};

export function reviewStatus(status: ReviewStatus): { label: string; tone: string } {
  return PILLS[status] ?? { label: status, tone: '' };
}

/** A share of pixels as people read it: 0.0321 -> "3.2%", tiny shares keep a digit. */
export function pixelShare(ratio: number): string {
  const p = ratio * 100;
  if (p === 0) return '0%';
  return `${p >= 1 ? Number(p.toFixed(1)) : Number(p.toPrecision(1))}%`;
}

/** What happened, in one line: `Screenshot "checkout" changed: 3.2% of pixels differ.` */
export function reviewLine(r: Pick<ScreenshotReview, 'name' | 'outcome' | 'ratio'>): string {
  return r.outcome === 'missing'
    ? `Screenshot "${r.name}" has no baseline yet.`
    : `Screenshot "${r.name}" changed: ${pixelShare(r.ratio ?? 0)} of pixels differ.`;
}

/** What approving does, for the button's neighbour text. */
export function approveHint(r: Pick<ScreenshotReview, 'outcome'>): string {
  return r.outcome === 'missing' ? 'Approving makes this screenshot the baseline.' : 'Approving makes this screenshot the new baseline; runs compare with it from then on.';
}

/** A stored PNG as an image source. */
export function pictureSrc(base64: string | null): string | undefined {
  return base64 ? `data:image/png;base64,${base64}` : undefined;
}

/** Which actions an Author may take: approve unless approved, dismiss only while it waits. */
export function reviewActions(status: ReviewStatus): { approve: boolean; dismiss: boolean } {
  return { approve: status !== 'approved', dismiss: status === 'open' };
}

/** The page's address for one review: all statuses, scrolled to it. */
export function reviewHref(project: string, id: string): string {
  return `/projects/${encodeURIComponent(project)}/screenshots?status=all#review-${encodeURIComponent(id)}`;
}

/** The review a run step's failed visual check opened, for the run page's link to it. */
export function reviewForStep(step: Pick<RunStep, 'file' | 'flowId' | 'visual'>, reviews: readonly ScreenshotReview[]): ScreenshotReview | undefined {
  const v = step.visual;
  if (!v || !step.file) return undefined;
  return reviews.find((r) => r.file === step.file && r.flowId === step.flowId && r.name === v.name && r.browser === v.variant);
}

/** A run step's failed visual check in one line, or undefined when it has none. */
export function visualLine(step: Pick<RunStep, 'visual'>): string | undefined {
  const v = step.visual;
  return v ? reviewLine({ name: v.name, outcome: v.outcome, ratio: v.ratio }) : undefined;
}
