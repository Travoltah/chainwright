import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow } from './parse.js';
import { RecordedFlowError, recordedFlowNames, recordedFlowText, recordedStepId } from './recorded.js';

const actions = [{ goto: '/' }, { click: { role: 'button', name: 'Save' } }];

describe('recorded steps as flow text', () => {
  it('makes a new flow named after its file', () => {
    assert.deepEqual(recordedFlowNames('flows/Todo App.flow.yaml'), { id: 'recorded.todo-app', title: 'Todo app' });
    assert.deepEqual(recordedFlowNames('2024.flow.yaml'), { id: 'recorded.flow', title: '2024' });
    const { text, stepId } = recordedFlowText({ file: 'todo.flow.yaml', actions, today: '2026-12-30' });
    assert.equal(stepId, 'recorded');
    assert.equal(
      text,
      'flow: Todo\nid: recorded.todo\nsteps:\n  # Recorded on 2026-12-30. Add checks (expect) for what should be true afterwards.\n  - id: recorded\n    channel: web\n    actions:\n      - goto: /\n      - click: { role: button, name: Save }\n',
    );
    assert.ok(parseFlow(text).flow);
  });

  it('writes mobile steps, with bare words such as launch (ADR 0062)', () => {
    const mobile = ['launch', { fill: { target: { placeholder: 'PIN' }, value: '${secrets.pin}' } }, { tap: { role: 'button', name: 'Log in' } }];
    const { text } = recordedFlowText({ file: 'agent.flow.yaml', channel: 'mobile', timeout: '2m', actions: mobile, today: '2026-12-30' });
    assert.match(text, /    channel: mobile\n    timeout: 2m\n    actions:\n      - launch\n      - fill: \{ target: \{ placeholder: PIN \}, value: "\$\{secrets\.pin\}" \}\n      - tap: \{ role: button, name: Log in \}\n$/);
    const parsed = parseFlow(text);
    assert.ok(parsed.flow, JSON.stringify(parsed.issues));
  });

  it('picks a free step id, and explains files it cannot add to', () => {
    const flow = 'flow: X\nid: x\nsteps:\n  - id: recorded\n    channel: web\n    actions:\n      - goto: /\n';
    assert.equal(recordedStepId(flow, 'x.flow.yaml'), 'recorded_2');
    assert.throws(() => recordedStepId(flow, 'x.flow.yaml', 'recorded'), /x\.flow\.yaml already has a step "recorded"\. Choose another id\./);
    assert.throws(() => recordedStepId(flow, 'x.flow.yaml', 'Bad-Id'), /is not a step id/);
    assert.throws(() => recordedStepId('flow: [', 'x.flow.yaml'), RecordedFlowError);
    const inline = 'flow: X\nid: x\nsteps: [{ id: a, channel: web, actions: [{ goto: / }] }]\n';
    assert.throws(() => recordedFlowText({ existing: inline, file: 'x.flow.yaml', actions, today: '2026-12-30' }), /written one item per line/);
  });
});
