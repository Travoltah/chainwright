import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ElementFingerprint } from './adapters/types.js';
import { cosine, describeElement, familyOf, MEANING_POOL, meaningPool, MIN_SCORE, rankElements, scoreElement, similarity, targetsFor, type ElementDescription } from './heal.js';

const page = { path: '/login', title: 'Sign in' };

const logIn: ElementFingerprint = {
  action: 2,
  type: 'click',
  target: { role: 'button', name: 'Log in' },
  role: 'button',
  name: 'Log in',
  tag: 'button',
  text: 'Log in',
  attributes: { type: 'submit' },
  labels: ['Agent sign-in'],
  ancestors: ['form "Agent login"'],
  box: { x: 0.1, y: 0.3, width: 0.08, height: 0.04 },
  index: 0,
  page,
};

const element = (e: Partial<ElementDescription> & { tag: string }): ElementDescription => ({
  attributes: {},
  labels: [],
  ancestors: [],
  index: 0,
  page,
  ...e,
});

const renamed = element({
  role: 'button',
  name: 'Sign in',
  tag: 'button',
  text: 'Sign in',
  attributes: { type: 'submit' },
  labels: ['Agent sign-in'],
  ancestors: ['form "Agent login"'],
  box: { x: 0.1, y: 0.3, width: 0.08, height: 0.04 },
});
const help = element({ role: 'button', name: 'Help', tag: 'button', text: 'Help', attributes: { type: 'button' }, labels: ['Agent sign-in'], index: 1, box: { x: 0.8, y: 0.05, width: 0.05, height: 0.04 } });
const field = element({ role: 'textbox', name: 'Agent ID', tag: 'input', attributes: { name: 'agent' }, labels: ['Agent ID', 'Agent sign-in'], ancestors: ['form "Agent login"'] });

describe('healing by rules', () => {
  it('compares text by shared words and, for short text, by spelling', () => {
    assert.equal(similarity('Log in', 'log  in'), 1);
    assert.equal(similarity('Log in', ''), 0);
    assert.ok(similarity('Log in', 'Sign in') > 0.5 && similarity('Log in', 'Sign in') < 0.6);
    assert.ok(similarity('Submit payment', 'Submit the payment') >= 0.66);
    assert.ok(similarity('Log in', 'Delete account') < 0.3);
  });

  it('groups elements that can stand in for each other', () => {
    assert.equal(familyOf({ role: 'button', tag: 'a', attributes: {} }), 'press');
    assert.equal(familyOf({ role: 'link', tag: 'a', attributes: {} }), 'press');
    assert.equal(familyOf({ tag: 'input', attributes: { type: 'submit' } }), 'press');
    assert.equal(familyOf({ tag: 'input', attributes: {} }), 'field');
    assert.equal(familyOf({ role: 'combobox', tag: 'select', attributes: {} }), 'field');
    assert.equal(familyOf({ tag: 'input', attributes: { type: 'checkbox' } }), 'check');
  });

  it('finds a renamed button in the same place, with evidence', () => {
    const { winner, ranked } = rankElements(logIn, [field, help, renamed]);
    assert.ok(winner, JSON.stringify(ranked));
    assert.equal(winner.index, 2);
    assert.equal(winner.description, 'button "Sign in"');
    assert.ok(winner.score >= MIN_SCORE, String(winner.score));
    assert.ok(winner.evidence.includes('inside the same form "Agent login"'), winner.evidence.join('; '));
    assert.ok(winner.evidence.some((e) => e.startsWith('name "Sign in" vs "Log in"')));
    assert.deepEqual(ranked.map((r) => r.index), [2, 1], 'the text field is not a button, so it is not compared');
  });

  it('finds nothing on an unrelated page, and says why', () => {
    const remove = element({ role: 'button', name: 'Delete account', tag: 'button', attributes: { type: 'button' }, labels: ['Settings'], ancestors: ['form "Profile"'] });
    const { winner, reason, ranked } = rankElements(logIn, [remove]);
    assert.equal(winner, undefined);
    assert.ok((ranked[0]?.score ?? 1) < 0.5);
    assert.match(reason ?? '', /^Nothing on the page is close enough to button "Log in" \(best button "Delete account", 0\.\d+\)$/);
    assert.equal(rankElements(logIn, []).reason, 'Nothing on the page is like button "Log in"');
  });

  it('gives no candidate when two elements are about as likely', () => {
    const twin = { ...renamed, index: 1, box: { x: 0.1, y: 0.35, width: 0.08, height: 0.04 } };
    const { winner, reason } = rankElements(logIn, [renamed, twin]);
    assert.equal(winner, undefined);
    assert.match(reason ?? '', /are equally likely$/);
  });

  it('counts a test id more than anything else, when the fingerprint has one', () => {
    const fp = { ...logIn, attributes: { ...logIn.attributes, 'data-testid': 'login' } };
    const kept = scoreElement(fp, { ...renamed, name: 'Continue', text: 'Continue', attributes: { type: 'submit', 'data-testid': 'login' } }, 0);
    const lost = scoreElement(fp, { ...renamed, name: 'Continue', text: 'Continue' }, 0);
    assert.ok(kept.score >= MIN_SCORE, String(kept.score));
    assert.ok(lost.score < MIN_SCORE, String(lost.score));
    assert.ok(lost.evidence.includes('test id "login" is gone'));
  });

  it('lets read use any element, and other actions only their own kind', () => {
    const cell = element({ tag: 'td', text: 'Completed', ancestors: ['table'] });
    const fp: ElementFingerprint = { ...logIn, type: 'read', role: 'link', name: 'Completed', tag: 'a', text: 'Completed', attributes: {}, labels: [], ancestors: ['table'], index: 0 };
    assert.equal(rankElements(fp, [cell]).ranked.length, 1);
    assert.equal(rankElements({ ...fp, type: 'click' }, [cell]).ranked.length, 0);
  });

  it('proposes readable targets, role and name first, never CSS', () => {
    assert.deepEqual(targetsFor(renamed, undefined).slice(0, 2), [
      { role: 'button', name: 'Sign in' },
      { role: 'button', name: 'Sign in', exact: true },
    ]);
    const input = element({ role: 'textbox', name: 'Agent ID', tag: 'input', attributes: { placeholder: 'e.g. 40211', 'data-testid': 'agent' } });
    const targets = targetsFor(input, 'Agent ID');
    assert.deepEqual(targets.map((t) => Object.keys(t as object).filter((k) => k !== 'exact')[0]), ['role', 'role', 'label', 'label', 'testId', 'placeholder', 'placeholder']);
    assert.ok(targets.every((t) => typeof t === 'object' && !('css' in t)));
  });

  it('describes elements the way the step messages do', () => {
    assert.equal(describeElement({ role: 'button', name: 'Log in', tag: 'button' }), 'button "Log in"');
    assert.equal(describeElement({ tag: 'td', text: 'Completed' }), 'td "Completed"');
    assert.equal(describeElement({ tag: 'div' }), 'div');
  });
});

describe('healing by meaning (build plan 12.3c)', () => {
  // "Log in" became "Continue": no letters or words in common, so rules alone cannot tell it from "Cancel".
  const reworded = element({ ...renamed, name: 'Continue', text: 'Continue' });
  const cancel = element({ ...renamed, name: 'Cancel', text: 'Cancel', attributes: { type: 'submit' }, index: 1, box: { x: 0.2, y: 0.3, width: 0.08, height: 0.04 } });
  const pageNow = [cancel, reworded];

  it('finds a reworded button that rules alone miss, when its name means the same', () => {
    const byRules = rankElements(logIn, pageNow);
    assert.equal(byRules.winner, undefined, JSON.stringify(byRules.ranked));
    const pool = meaningPool(logIn, pageNow, byRules.ranked);
    assert.deepEqual([...pool].sort(), [0, 1]);
    const byMeaning = rankElements(logIn, pageNow, new Map([[1, 0.92], [0, 0.18]]));
    assert.equal(byMeaning.winner?.description, 'button "Continue"');
    assert.ok((byMeaning.winner?.score ?? 0) >= MIN_SCORE);
    assert.ok(byMeaning.winner?.evidence.includes('name "Continue" vs "Log in": 0.92 by meaning'), byMeaning.winner?.evidence.join('; '));
  });

  it('keeps the spelling score when it is higher, and gives the same result without meanings', () => {
    const withLow = scoreElement(logIn, renamed, 0, 0.1);
    assert.deepEqual(withLow, scoreElement(logIn, renamed, 0));
    assert.deepEqual(rankElements(logIn, [renamed, help], new Map()), rankElements(logIn, [renamed, help]));
  });

  it('does not let meaning rescue an element whose structure is wrong', () => {
    const elsewhere = element({ role: 'button', name: 'Continue', tag: 'button', attributes: { type: 'button' }, index: 4 });
    const ranked = rankElements(logIn, [elsewhere], new Map([[0, 1]]));
    assert.equal(ranked.winner, undefined);
    assert.match(ranked.reason ?? '', /^Nothing on the page is close enough/);
  });

  it('compares only named elements, and at most MEANING_POOL of them', () => {
    const many = Array.from({ length: 30 }, (_, i) => element({ role: 'button', name: `Button ${i}`, tag: 'button', index: i }));
    const unnamed = element({ role: 'button', tag: 'button' });
    const all = [unnamed, ...many];
    const pool = meaningPool(logIn, all, rankElements(logIn, all).ranked);
    assert.equal(pool.length, MEANING_POOL);
    assert.ok(!pool.includes(0), 'the button without a name is not sent');
    assert.deepEqual(meaningPool({ ...logIn, name: undefined } as unknown as typeof logIn, all, rankElements(logIn, all).ranked), []);
  });

  it('measures vectors by cosine', () => {
    assert.equal(cosine([1, 0], [1, 0]), 1);
    assert.equal(cosine([1, 0], [0, 1]), 0);
    assert.ok(Math.abs(cosine([1, 1], [1, 0]) - Math.SQRT1_2) < 1e-9);
    assert.equal(cosine([], []), 0);
    assert.equal(cosine([0, 0], [1, 0]), 0);
    assert.equal(cosine([1], [1, 0]), 0);
  });
});
