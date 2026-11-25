import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeTagFilter, isEmptyTagFilter, matchesTags, parseTagFilter } from './tags.js';

describe('tag filters', () => {
  const flow = ['smoke', 'Payments', 'release-blocking'];

  it('treats commas as OR and repeated options as AND', () => {
    assert.ok(matchesTags(flow, parseTagFilter(['smoke,lending'])));
    assert.ok(matchesTags(flow, parseTagFilter(['smoke', 'payments'])));
    assert.ok(!matchesTags(flow, parseTagFilter(['smoke', 'lending'])));
    assert.ok(!matchesTags(flow, parseTagFilter(['nightly'])));
  });

  it('excludes flows with any excluded tag and ignores case and spaces', () => {
    assert.ok(!matchesTags(flow, parseTagFilter([], [' PAYMENTS '])));
    assert.ok(matchesTags(flow, parseTagFilter([' SMOKE '], ['wip'])));
    assert.ok(!matchesTags(['smoke', 'wip'], parseTagFilter(['smoke'], ['wip,flaky'])));
  });

  it('matches everything when empty', () => {
    const f = parseTagFilter([], []);
    assert.ok(isEmptyTagFilter(f));
    assert.ok(matchesTags([], f));
    assert.ok(isEmptyTagFilter(parseTagFilter([' , '])));
  });

  it('describes a filter in words', () => {
    assert.equal(describeTagFilter(parseTagFilter(['smoke,payments', 'release-blocking'], ['wip'])), 'smoke or payments, and release-blocking; not wip');
    assert.equal(describeTagFilter(parseTagFilter([])), 'all flows');
  });
});
