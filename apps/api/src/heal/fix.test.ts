import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyTargetFix } from './fix.js';

const flow = `# Signs in and checks the greeting.
flow: Sign in
id: test.sign-in
steps:
  - id: open
    channel: web
    actions:
      - goto: /page
      # The name field
      - fill: { target: { label: Your name }, value: Ada Lovelace }
      - click: { role: button, name: Log in } # the main button
  - id: check
    channel: web
    actions:
      - expect:
          target:
            text: Clicked
          visible: true
`;

const fix = { stepId: 'open', action: 2, from: { role: 'button', name: 'Log in' }, to: { role: 'button', name: 'Sign in' } };

describe('applyTargetFix (12.4b)', () => {
  it('changes only that target, keeping comments and the rest of the file', () => {
    const out = applyTargetFix(flow, fix);
    assert.ok('content' in out, JSON.stringify(out));
    assert.equal(out.content, flow.replace('{ role: button, name: Log in }', '{ role: button, name: Sign in }'));
  });

  it('writes the keys in the order the flow format uses, whatever order the stored target has', () => {
    const out = applyTargetFix(flow, { ...fix, from: { name: 'Log in', role: 'button' }, to: { name: 'Sign in', role: 'button' } });
    assert.ok('content' in out, JSON.stringify(out));
    assert.match(out.content, /- click: \{ role: button, name: Sign in \} # the main button\n/);
  });

  it('changes a target kept under target:, in block style when it was block style', () => {
    const out = applyTargetFix(flow, { stepId: 'check', action: 0, from: { text: 'Clicked' }, to: { testId: 'state' } });
    assert.ok('content' in out, JSON.stringify(out));
    assert.equal(out.content, flow.replace('            text: Clicked', '            testId: state'));
  });

  it('changes a fill target and keeps its value', () => {
    const out = applyTargetFix(flow, { stepId: 'open', action: 1, from: { label: 'Your name' }, to: { role: 'textbox', name: 'Full name' } });
    assert.ok('content' in out, JSON.stringify(out));
    assert.match(out.content, /# The name field\n {6}- fill: \{ target: \{ role: textbox, name: Full name \}, value: Ada Lovelace \}\n/);
  });

  it('writes without spaces inside braces when the file is written that way', () => {
    const tight = flow.replaceAll('{ ', '{').replaceAll(' }', '}');
    const out = applyTargetFix(tight, fix);
    assert.ok('content' in out);
    assert.match(out.content, /- click: \{role: button, name: Sign in\} # the main button/);
  });

  it('changes the target of a mobile step, read with the mobile parsers (19.5a)', () => {
    const app = [
      'flow: Agent app',
      'id: test.agent-app',
      'steps:',
      '  - id: sign_in',
      '    channel: mobile',
      '    actions:',
      '      - launch',
      '      - fill: { target: { testId: pin }, value: "4321" }',
      '      - tap: { role: button, name: Log in }',
      '      - tap: { role: image, name: Help }',
      '',
    ].join('\n');
    const tap = applyTargetFix(app, { stepId: 'sign_in', action: 2, from: { role: 'button', name: 'Log in' }, to: { role: 'button', name: 'Sign in' } });
    assert.ok('content' in tap, JSON.stringify(tap));
    assert.equal(tap.content, app.replace('tap: { role: button, name: Log in }', 'tap: { role: button, name: Sign in }'));
    const image = applyTargetFix(app, { stepId: 'sign_in', action: 3, from: { role: 'image', name: 'Help' }, to: { label: 'Support' } });
    assert.ok('content' in image, JSON.stringify(image));
    assert.match(image.content, /- tap: \{ label: Support \}\n/);
    assert.deepEqual(applyTargetFix(app, { stepId: 'sign_in', action: 0, from: { text: 'x' }, to: { text: 'y' } }), { stale: 'step "sign_in" no longer has action 1' });
  });

  it('is stale when the file no longer has the old target there', () => {
    const changed = flow.replace('name: Log in', 'name: Continue');
    assert.deepEqual(applyTargetFix(changed, fix), { stale: 'action 3 of step "open" no longer targets {"role":"button","name":"Log in"}' });
    assert.deepEqual(applyTargetFix(flow, { ...fix, stepId: 'gone' }), { stale: 'the flow no longer has a step "gone"' });
    assert.deepEqual(applyTargetFix(flow, { ...fix, action: 7 }), { stale: 'step "open" no longer has action 8' });
    assert.deepEqual(applyTargetFix(flow, { ...fix, action: 0 }), { stale: 'action 1 of step "open" no longer targets {"role":"button","name":"Log in"}' });
    assert.deepEqual(applyTargetFix('steps: [', fix), { stale: 'the flow file is no longer valid YAML' });
  });
});
