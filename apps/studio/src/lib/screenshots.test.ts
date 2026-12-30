import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pictureSrc, pixelShare, reviewActions, reviewFilter, reviewForStep, reviewHref, reviewLine, visualLine, type ScreenshotReview } from './screenshots.ts';

const review = (over: Partial<ScreenshotReview> = {}): ScreenshotReview => ({
  id: '11111111-1111-4111-8111-111111111111',
  file: 'checkout.flow.yaml',
  flowId: 'payments.checkout',
  stepId: 'look',
  name: 'checkout',
  browser: 'chromium',
  outcome: 'changed',
  ratio: 0.0321,
  status: 'open',
  seen: 1,
  firstRunId: null,
  lastRunId: null,
  pictures: { screenshot: 'iVBOR', baseline: 'iVBOR', difference: 'iVBOR' },
  decidedBy: null,
  decidedAt: null,
  createdAt: '2026-12-29T09:00:00.000Z',
  updatedAt: '2026-12-29T09:00:00.000Z',
  ...over,
});

describe('screenshot reviews in the studio', () => {
  it('says what happened in plain words', () => {
    assert.equal(reviewLine(review()), 'Screenshot "checkout" changed: 3.2% of pixels differ.');
    assert.equal(reviewLine(review({ outcome: 'missing', ratio: null })), 'Screenshot "checkout" has no baseline yet.');
    assert.deepEqual([pixelShare(0), pixelShare(0.5), pixelShare(0.00042)], ['0%', '50%', '0.04%']);
    assert.equal(visualLine({ visual: { name: 'home', variant: 'chromium', outcome: 'missing', ratio: null } }), 'Screenshot "home" has no baseline yet.');
    assert.equal(visualLine({ visual: null }), undefined);
  });

  it('offers the right actions and filters', () => {
    assert.deepEqual(reviewActions('open'), { approve: true, dismiss: true });
    assert.deepEqual(reviewActions('dismissed'), { approve: true, dismiss: false });
    assert.deepEqual(reviewActions('approved'), { approve: false, dismiss: false });
    assert.equal(reviewFilter('approved'), 'approved');
    assert.equal(reviewFilter('nonsense'), 'open');
    assert.equal(pictureSrc('iVBOR'), 'data:image/png;base64,iVBOR');
    assert.equal(pictureSrc(null), undefined);
  });

  it('finds the review of a run step, and links to it', () => {
    const r = review();
    const step = { file: 'checkout.flow.yaml', flowId: 'payments.checkout', visual: { name: 'checkout', variant: 'chromium', outcome: 'changed' as const, ratio: 0.03 } };
    assert.equal(reviewForStep(step, [review({ browser: 'firefox', id: 'x' }), r]), r);
    assert.equal(reviewForStep({ ...step, visual: null }, [r]), undefined);
    assert.equal(reviewForStep({ ...step, file: null }, [r]), undefined);
    assert.equal(reviewHref('pay ments', r.id), '/projects/pay%20ments/screenshots?status=all#review-11111111-1111-4111-8111-111111111111');
  });
});
