import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeTarget, parseWebAction } from './web.js';
import { parseFlow } from './parse.js';

describe('parseWebAction', () => {
  it('parses every action type', () => {
    assert.deepEqual(parseWebAction({ goto: '/login' }), { type: 'goto', url: '/login' });
    assert.deepEqual(parseWebAction({ click: { role: 'button', name: 'Log in' } }), {
      type: 'click',
      target: { role: 'button', name: 'Log in' },
    });
    assert.deepEqual(parseWebAction({ fill: { target: { label: 'Amount' }, value: 500 } }), {
      type: 'fill',
      target: { label: 'Amount' },
      value: '500',
    });
    assert.deepEqual(parseWebAction({ press: 'Enter' }), { type: 'press', key: 'Enter' });
    assert.deepEqual(parseWebAction({ waitFor: { text: 'Welcome' } }), { type: 'waitFor', target: { text: 'Welcome' }, state: 'visible' });
    assert.deepEqual(parseWebAction({ waitFor: { target: '#spinner', state: 'hidden' } }), { type: 'waitFor', target: '#spinner', state: 'hidden' });
    assert.deepEqual(parseWebAction({ expect: { target: { testId: 'status' }, contains: 'Comp', visible: true } }), {
      type: 'expect',
      target: { testId: 'status' },
      contains: 'Comp',
      visible: true,
    });
    assert.deepEqual(parseWebAction({ read: { name: 'ref', target: { css: '.ref' }, attribute: 'data-id' } }), {
      type: 'read',
      name: 'ref',
      target: { css: '.ref' },
      attribute: 'data-id',
    });
    assert.deepEqual(parseWebAction({ screenshot: 'after login' }), { type: 'screenshot', label: 'after login' });
  });

  it('accepts nested targets with position and container', () => {
    const a = parseWebAction({ click: { role: 'link', name: 'Open', nth: 1, within: { role: 'row', name: 'TX9F2K' } } });
    assert.equal(a.type === 'click' && describeTarget(a.target), 'link "Open" #2 in row "TX9F2K"');
  });

  it('explains mistakes in plain words', () => {
    const msg = (raw: unknown): string => {
      try {
        parseWebAction(raw);
        return 'no error';
      } catch (e) {
        return (e as Error).message;
      }
    };
    assert.match(msg({ clik: 'x' }), /Unknown action "clik"/);
    assert.match(msg({ click: 'a', fill: 'b' }), /exactly one key/);
    assert.match(msg({ click: {} }), /needs one of: role, label, text/);
    assert.match(msg({ click: { text: 'a', css: 'b' } }), /one way to find the element; found text and css/);
    assert.match(msg({ click: { role: 'buton' } }), /"buton" is not a known role/);
    assert.match(msg({ click: { text: 'a', name: 'b' } }), /"name" goes with "role"/);
    assert.match(msg({ fill: { target: { label: 'x' } } }), /fill needs a value/);
    assert.match(msg({ expect: { target: 'x' } }), /expect needs one of/);
    assert.match(msg({ waitFor: { target: 'x', state: 'gone' } }), /state is one of/);
    assert.match(msg({ read: { name: 'bad name', target: 'x' } }), /read needs a name/);
    assert.match(msg({ click: { text: 'a', nth: -1 } }), /position counting from 0/);
    assert.match(msg({ expect: { screenshot: 'a/b' } }), /screenshot needs a name of letters, digits/);
    assert.match(msg({ expect: { screenshot: 'home', tolerance: 5 } }), /share of pixels that may differ, from 0 to 1/);
    assert.match(msg({ expect: { screenshot: 'home', target: 'x', fullPage: true } }), /leave it out with a target/);
    assert.match(msg({ expect: { screenshot: 'home', text: 'x' } }), /Unknown key "text"/);
  });

  it('parses visual checks', () => {
    assert.deepEqual(parseWebAction({ expect: { screenshot: 'checkout' } }), { type: 'expectScreenshot', name: 'checkout', mask: [], tolerance: 0, fullPage: false });
    assert.deepEqual(parseWebAction({ expect: { screenshot: 'receipt-${data.id}', target: { testId: 'receipt' }, mask: { css: '.clock' }, tolerance: 0.01 } }), {
      type: 'expectScreenshot',
      name: 'receipt-${data.id}',
      target: { testId: 'receipt' },
      mask: [{ css: '.clock' }],
      tolerance: 0.01,
      fullPage: false,
    });
    assert.equal((parseWebAction({ expect: { screenshot: 'all', fullPage: true } }) as { fullPage: boolean }).fullPage, true);
  });
});

describe('web steps in flows', () => {
  it('reports action problems at the right line and warns about typed passwords', () => {
    const { flow, issues } = parseFlow(
      [
        'flow: X',
        'id: x',
        'steps:',
        '  - id: login',
        '    channel: web',
        '    actions:',
        '      - goto: /login',
        '      - fill: { target: { label: Password }, value: hunter2 }',
        '      - click: { role: buton, name: Log in }',
      ].join('\n'),
    );
    assert.equal(flow, undefined);
    const err = issues.find((i) => i.level === 'error');
    assert.match(err?.message ?? '', /^Action 3: "buton" is not a known role/);
    assert.equal(err?.path, 'steps[0].actions[2].click.role');
    assert.equal(err?.line, 9);
    const warn = issues.find((i) => i.level === 'warning');
    assert.match(warn?.message ?? '', /types a password or PIN in plain text/);
  });
});
