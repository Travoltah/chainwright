import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { likelyFixLine, proposalHref, acceptedLine, acceptedQuery, afterView, beforeImage, matchPercent, proposalActions, proposalFilter, proposalForStep, proposalLine, proposalStatus, type HealProposal } from './heal.js';

const proposal = (over: Partial<HealProposal> = {}): HealProposal => ({
  id: 'p-1',
  file: 'agent-sign-in.flow.yaml',
  stepId: 'sign_in',
  action: 2,
  from: { role: 'button', name: 'Log in' },
  to: { role: 'button', name: 'Sign in' },
  description: 'button "Sign in"',
  score: 0.864,
  evidence: ['role button: same'],
  best: [],
  status: 'proposed',
  seen: 1,
  firstRunId: 'r-1',
  lastRunId: 'r-1',
  beforePicture: 'iVBORw0KGgo=',
  after: null,
  decidedBy: null,
  decidedAt: null,
  createdAt: '2026-12-27T10:00:00.000Z',
  updatedAt: '2026-12-27T10:00:00.000Z',
  ...over,
});

describe('proposed fixes in the studio (12.4c)', () => {
  it('describes a fix in one line, with its match as a percentage', () => {
    assert.equal(proposalLine(proposal()), 'Action 3 of sign_in: button "Log in" becomes button "Sign in".');
    assert.equal(matchPercent(0.864), '86%');
    assert.deepEqual(proposalStatus('proposed'), { label: 'Waiting for review', tone: 'warn' });
  });

  it('reads the status filter, falling back to the proposals waiting for review', () => {
    assert.equal(proposalFilter('all'), 'all');
    assert.equal(proposalFilter('stale'), 'stale');
    assert.equal(proposalFilter(undefined), 'proposed');
    assert.equal(proposalFilter('everything'), 'proposed');
  });

  it('shows the before picture inline and the after screenshot as evidence', () => {
    assert.equal(beforeImage(proposal()), 'data:image/png;base64,iVBORw0KGgo=');
    assert.equal(beforeImage(proposal({ beforePicture: null })), undefined);
    assert.equal(afterView(proposal()), undefined);
    const after = afterView(proposal({ after: { kind: 'screenshot', label: 'Likely fix outlined', content: '', download: { url: 'https://files.example/a.png', expiresAt: '' } } }));
    assert.equal(after?.image, 'https://files.example/a.png');
  });

  it('offers accept unless accepted, and reject only while a fix waits', () => {
    assert.deepEqual(proposalActions('proposed'), { accept: true, reject: true });
    assert.deepEqual(proposalActions('stale'), { accept: true, reject: true });
    assert.deepEqual(proposalActions('rejected'), { accept: true, reject: false });
    assert.deepEqual(proposalActions('accepted'), { accept: false, reject: false });
  });

  it('says where an accepted fix went', () => {
    const p = proposal({ status: 'accepted' });
    assert.equal(acceptedLine(p), 'Accepted: agent-sign-in.flow.yaml now uses button "Sign in". The next run uses it.');
    assert.match(acceptedLine(p, { number: 4, opened: true }), /^Accepted: pull request #4 changes agent-sign-in\.flow\.yaml/);
    assert.match(acceptedLine(p, { number: 4, opened: false }), /^Accepted: added to your pull request #4/);
    assert.match(acceptedLine(p, { number: 4, opened: true }, 'gitlab'), /^Accepted: merge request !4 changes .* once the merge request is merged\.$/);
    const pr = { number: 4, url: 'https://github.example/pull/4', branch: 'b', base: 'main', opened: true };
    assert.equal(acceptedQuery({ proposal: p, change: { file: p.file, hash: 'h', commit: null, pullRequest: null } }), 'accepted=p-1');
    assert.equal(acceptedQuery({ proposal: p, change: { file: p.file, hash: 'h', commit: 'c', pullRequest: pr } }), 'accepted=p-1&pr=4&opened=1');
  });

  it("finds the proposal a step's heal candidate became, whatever order the target's keys have", () => {
    const heal = { action: 2, from: { role: 'button', name: 'Log in' }, candidate: { target: { role: 'button', name: 'Sign in' }, description: 'button "Sign in"', score: 0.86, evidence: [] }, best: [] };
    const step = { file: 'agent-sign-in.flow.yaml', stepId: 'sign_in', heal };
    const stored = proposal({ to: { name: 'Sign in', role: 'button' } });
    assert.equal(proposalForStep(step, [proposal({ id: 'other', action: 1 }), stored])?.id, 'p-1');
    assert.equal(proposalForStep({ ...step, heal: { ...heal, carried: true } }, [stored]), undefined);
    assert.equal(proposalForStep({ ...step, file: null }, [stored]), undefined);
    assert.equal(proposalForStep({ ...step, heal: null }, [stored]), undefined);
    assert.equal(likelyFixLine(step), 'Action 3: button "Log in" was missing; it is most likely button "Sign in" now (match 86%).');
    assert.equal(likelyFixLine({ heal: { ...heal, used: true } }), undefined);
    assert.equal(proposalHref('pay ments', 'p-1'), '/projects/pay%20ments/fixes?status=all#fix-p-1');
  });
});
