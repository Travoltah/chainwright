/**
 * Proposed fixes from self-healing, as the review queue shows them (build plan 12.4c, ADR 0048 section 5). The API
 * stores and changes them; these helpers only describe them.
 */
import { targetWords, viewEvidence, type Evidence, type EvidenceView, type RunStep, type WebTarget } from './runs.ts';
import { gitWords, requestName, type GitProvider } from './git-hosts.ts';

export const PROPOSAL_STATUSES = ['proposed', 'accepted', 'rejected', 'stale'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface HealProposal {
  id: string;
  file: string;
  stepId: string;
  /** The action's place in the step's actions, counting from 0. */
  action: number;
  from: WebTarget;
  to: WebTarget;
  description: string;
  score: number;
  evidence: string[];
  best: { description: string; score: number }[];
  status: ProposalStatus;
  seen: number;
  firstRunId: string | null;
  lastRunId: string | null;
  /** The element as it was in its last passing run: a PNG, base64. */
  beforePicture: string | null;
  /** The failing page with the likely element outlined, stored evidence. */
  after: Evidence | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What accepting answers: the proposal, and where the change went. */
export interface AcceptedFix {
  proposal: HealProposal;
  change: { file: string; hash: string; commit: string | null; pullRequest: { number: number; url: string; branch: string; base: string; opened: boolean } | null };
}

/** The filters the queue offers, first the default. */
export const PROPOSAL_FILTERS: { value: ProposalStatus | 'all'; label: string }[] = [
  { value: 'proposed', label: 'Waiting for review' },
  { value: 'accepted', label: 'Accepted' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'stale', label: 'Stale' },
  { value: 'all', label: 'All' },
];

/** The filter for a `?status=` value; anything unknown is the default. */
export function proposalFilter(value: string | undefined): ProposalStatus | 'all' {
  return PROPOSAL_FILTERS.find((f) => f.value === value)?.value ?? 'proposed';
}

const STATUS_PILLS: Record<ProposalStatus, { label: string; tone: string }> = {
  proposed: { label: 'Waiting for review', tone: 'warn' },
  accepted: { label: 'Accepted', tone: 'good' },
  rejected: { label: 'Rejected', tone: 'bad' },
  stale: { label: 'Stale', tone: '' },
};

export function proposalStatus(status: ProposalStatus): { label: string; tone: string } {
  return STATUS_PILLS[status] ?? { label: status, tone: '' };
}

/** The fix in one line: `Action 3 of sign_in: button "Log in" becomes button "Sign in".` */
export function proposalLine(p: Pick<HealProposal, 'action' | 'stepId' | 'from' | 'to'>): string {
  return `Action ${p.action + 1} of ${p.stepId}: ${targetWords(p.from)} becomes ${targetWords(p.to)}.`;
}

/** The score as a percentage, the way people read a match: 0.864 -> "86%". */
export function matchPercent(score: number): string {
  return `${Math.round(score * 100)}%`;
}

/** The "before" picture as an image source, or undefined when the fingerprint kept none. */
export function beforeImage(p: Pick<HealProposal, 'beforePicture'>): string | undefined {
  return p.beforePicture ? `data:image/png;base64,${p.beforePicture}` : undefined;
}

/** The "after" screenshot as the run page shows evidence, or undefined when the run kept none. */
export function afterView(p: Pick<HealProposal, 'after'>): EvidenceView | undefined {
  return p.after ? viewEvidence(p.after) : undefined;
}

/** Which actions an Author may take on a proposal: accept unless accepted, reject only while it waits. */
export function proposalActions(status: ProposalStatus): { accept: boolean; reject: boolean } {
  return { accept: status !== 'accepted', reject: status === 'proposed' || status === 'stale' };
}

/** The queue's address after accepting: what to say comes back in the query string. */
export function acceptedQuery(a: AcceptedFix): string {
  const pr = a.change.pullRequest;
  const q = new URLSearchParams({ accepted: a.proposal.id });
  if (pr) {
    q.set('pr', String(pr.number));
    q.set('opened', pr.opened ? '1' : '0');
  }
  return q.toString();
}

/** What the queue says after accepting, in one sentence. `pr` is a linked project's pull request. */
export function acceptedLine(p: Pick<HealProposal, 'file' | 'to'>, pr?: { number: number; opened: boolean }, provider?: GitProvider | null): string {
  if (!pr) return `Accepted: ${p.file} now uses ${targetWords(p.to)}. The next run uses it.`;
  const name = requestName(pr.number, provider);
  const request = gitWords(provider).request;
  return pr.opened
    ? `Accepted: ${name} changes ${p.file} to use ${targetWords(p.to)}. Runs use it once the ${request} is merged.`
    : `Accepted: added to your ${name}, which changes ${p.file}. Runs use it once the ${request} is merged.`;
}

/** The same target, whatever order its keys come in (stored targets come back reordered). */
function sameTarget(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameTarget((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** A suggested fix (not used by the run), in one line for the run page, or undefined when there is none. */
export function likelyFixLine(step: Pick<RunStep, 'heal'>): string | undefined {
  const heal = step.heal;
  if (!heal?.candidate || heal.used) return undefined;
  return `Action ${heal.action + 1}: ${targetWords(heal.from)} was missing; it is most likely ${heal.candidate.description} now (match ${matchPercent(heal.candidate.score)}).`;
}

/** The queue's address for one proposal: all statuses, scrolled to it. */
export function proposalHref(project: string, id: string): string {
  return `/projects/${encodeURIComponent(project)}/fixes?status=all#fix-${encodeURIComponent(id)}`;
}

/** The proposal a run step's heal candidate became, for the run page's link to it. */
export function proposalForStep(step: Pick<RunStep, 'file' | 'stepId' | 'heal'>, proposals: readonly HealProposal[]): HealProposal | undefined {
  const heal = step.heal;
  if (!heal?.candidate || heal.carried || !step.file) return undefined;
  const target = heal.candidate.target;
  return proposals.find((p) => p.file === step.file && p.stepId === step.stepId && p.action === heal.action && sameTarget(p.to, target));
}
