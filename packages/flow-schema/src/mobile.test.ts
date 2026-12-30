import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeMobileAction, describeMobileTarget, parseMobileAction } from './mobile.js';
import { parseFlow } from './parse.js';

describe('parseMobileAction (ADR 0061)', () => {
  it('parses every action type, including the bare words', () => {
    assert.deepEqual(parseMobileAction('launch'), { type: 'launch', fresh: false });
    assert.deepEqual(parseMobileAction({ launch: 'fresh' }), { type: 'launch', fresh: true });
    assert.deepEqual(parseMobileAction('hideKeyboard'), { type: 'hideKeyboard' });
    assert.deepEqual(parseMobileAction({ tap: { role: 'button', name: 'Log in' } }), { type: 'tap', target: { role: 'button', name: 'Log in' } });
    assert.deepEqual(parseMobileAction({ fill: { target: { placeholder: 'Amount' }, value: 500 } }), { type: 'fill', target: { placeholder: 'Amount' }, value: '500' });
    assert.deepEqual(parseMobileAction({ press: 'back' }), { type: 'press', key: 'back' });
    assert.deepEqual(parseMobileAction({ scroll: { to: { text: 'Statement' } } }), { type: 'scroll', to: { text: 'Statement' }, direction: 'down' });
    assert.deepEqual(parseMobileAction({ swipe: 'left' }), { type: 'swipe', direction: 'left' });
    assert.deepEqual(parseMobileAction({ waitFor: { target: { text: 'Loading' }, state: 'hidden' } }), { type: 'waitFor', target: { text: 'Loading' }, state: 'hidden' });
    assert.deepEqual(parseMobileAction({ expect: { target: { testId: 'balance' }, contains: 'KES', enabled: true } }), {
      type: 'expect',
      target: { testId: 'balance' },
      contains: 'KES',
      enabled: true,
    });
    assert.deepEqual(parseMobileAction({ read: { name: 'ref', target: { label: 'Reference' } } }), { type: 'read', name: 'ref', target: { label: 'Reference' } });
    assert.deepEqual(parseMobileAction({ screenshot: 'receipt' }), { type: 'screenshot', label: 'receipt' });
  });

  it('explains mistakes in plain words, with where they are', () => {
    const fails = (raw: unknown, message: RegExp, at?: (string | number)[]): void => {
      try {
        parseMobileAction(raw);
      } catch (e) {
        assert.match((e as Error).message, message);
        if (at) assert.deepEqual((e as { at: unknown }).at, at);
        return;
      }
      assert.fail(`expected ${JSON.stringify(raw)} to be refused`);
    };
    fails({ click: { text: 'Save' } }, /Unknown action "click"\. Use one of: launch, tap/);
    fails({ tap: { css: '.save' } }, /Mobile screens have no CSS; use xpath/, ['tap', 'css']);
    fails({ tap: { role: 'heading', name: 'Hi' } }, /"heading" is not a mobile role/, ['tap', 'role']);
    fails({ tap: { text: 'A', label: 'B' } }, /one way to find the element; found label and text/);
    fails({ press: 'Enter' }, /press needs one of: back, enter, home, search/);
    fails({ swipe: 'sideways' }, /direction is one of: up, down, left, right/);
    fails({ expect: { target: { text: 'A' }, screenshot: 'x' } }, /Visual checks are not built for mobile steps yet/);
    fails({ launch: 'cold' }, /"fresh"/);
    fails('tap', /Each action is a map/);
  });

  it('describes targets and actions for transcripts', () => {
    assert.equal(describeMobileTarget({ role: 'button', name: 'Pay', nth: 1, within: { testId: 'sheet' } }), 'button "Pay" #2 in test id "sheet"');
    assert.equal(describeMobileAction({ type: 'scroll', to: { text: 'Help' }, direction: 'down' }), 'scroll down to text "Help"');
  });
});

describe('mobile steps in validation', () => {
  const flow = (actions: string): string =>
    ['flow: Mobile', 'id: test.mobile', 'steps:', '  - id: open', '    channel: mobile', '    actions:', ...actions.split('\n').map((l) => `      ${l}`), ''].join('\n');

  it('accepts a valid mobile step and warns about a PIN typed in plain text', () => {
    const result = parseFlow(flow(['- launch', '- fill: { target: { placeholder: PIN }, value: "1234" }', '- tap: { role: button, name: Confirm }', '- hideKeyboard'].join('\n')));
    assert.equal(result.issues.filter((i) => i.level === 'error').length, 0, JSON.stringify(result.issues));
    const warning = result.issues.find((i) => i.level === 'warning');
    assert.match(warning?.message ?? '', /Action 2 types a password or PIN in plain text/);
  });

  it('reports a wrong action on its line, with its number', () => {
    const result = parseFlow(flow(['- launch', '- tap: { css: ".x" }'].join('\n')));
    const error = result.issues.find((i) => i.level === 'error');
    assert.match(error?.message ?? '', /^Action 2: Unknown target key "css"/);
    assert.equal(error?.path, 'steps[0].actions[1].tap.css');
  });
});
