import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HEALABLE_ACTIONS, roleAndName } from './fingerprint.js';

describe('element fingerprints', () => {
  it('reads the role and accessible name from the first line of an aria snapshot', () => {
    assert.deepEqual(roleAndName('- button "Log in"'), { role: 'button', name: 'Log in' });
    assert.deepEqual(roleAndName('- textbox "Username"\n- text: hint'), { role: 'textbox', name: 'Username' });
    assert.deepEqual(roleAndName('- checkbox "Remember me" [checked]'), { role: 'checkbox', name: 'Remember me' });
    assert.deepEqual(roleAndName('- link "Say \\"hi\\""'), { role: 'link', name: 'Say "hi"' });
    assert.deepEqual(roleAndName('- combobox'), { role: 'combobox' });
  });

  it('gives no role for plain text or an empty snapshot', () => {
    assert.deepEqual(roleAndName('- text: Hello'), {});
    assert.deepEqual(roleAndName(''), {});
  });

  it('fingerprints only actions that can heal: never expect or waitFor', () => {
    assert.deepEqual([...HEALABLE_ACTIONS].sort(), ['check', 'click', 'fill', 'press', 'read', 'select', 'uncheck']);
  });
});
