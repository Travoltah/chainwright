import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Run, RunStep } from '../db/types.js';
import { EVENT_ID, RunEventHub, queuedEvent, storedEvents } from './events.js';

const at = new Date('2026-11-26T10:00:00Z');

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'r1',
    project_id: 'p1',
    environment_id: null,
    environment_name: null,
    status: 'passed',
    selection: {},
    trigger: 'api',
    created_by: 'test',
    queued_at: at,
    started_at: at,
    finished_at: at,
    summary: { status: 'passed' },
    message: null,
    junit_xml: '<testsuites/>',
    environment_config: null,
    secret_names: [],
    schedule_id: null,
    trigger_key: null,
    trigger_details: null,
    report_to: null,
    reported_at: null,
    defects_at: null,
    triaged_at: null,
    notified_at: null,
    testrail_at: null,
    zephyr_at: null,
    xray_at: null,
    commit: null,
    trends_at: null,
    trends_failures: 0,
    ...overrides,
  };
}

function step(position: number): RunStep {
  return {
    id: `s${position}`,
    run_id: 'r1',
    position,
    flow_id: 'f',
    flow_file: 'f.flow.yaml',
    row_number: null,
    row_label: null,
    phase: 'steps',
    step_id: `step${position}`,
    label: null,
    channel: 'api',
    status: 'passed',
    attempts: 1,
    started_at: at,
    duration_ms: 5,
    message: null,
    outputs: { assertions: [], extracted: {} },
    evidence: [{ kind: 'response', label: 'Response', content: 'large' }],
    run_flow_id: null,
    flow_step: null,
  };
}

describe('run events', () => {
  it('numbers events so every kind has its own place, ending after the last step', () => {
    const ids = [EVENT_ID.queued, EVENT_ID.started, EVENT_ID.stepStart(0), EVENT_ID.stepEnd(0), EVENT_ID.stepStart(1), EVENT_ID.stepEnd(1), EVENT_ID.finished(2)];
    assert.deepEqual(ids, [0, 1, 2, 3, 4, 5, 6]);
  });

  it('replays a finished run from stored rows, without evidence', () => {
    const events = storedEvents(run(), [step(0), step(1)]);
    assert.deepEqual(events.map((e) => [e.id, e.type]), [
      [0, 'run:queued'],
      [1, 'run:started'],
      [2, 'step:start'],
      [3, 'step:end'],
      [4, 'step:start'],
      [5, 'step:end'],
      [6, 'run:finished'],
    ]);
    assert.ok(!JSON.stringify(events).includes('large'), 'evidence is not streamed');
    assert.equal(events[3]?.data['status'], 'passed');
    assert.equal(events[2]?.data['status'], undefined, 'step:start has no outcome');
  });

  it('replays only what happened for a run that has not started', () => {
    const events = storedEvents(run({ status: 'queued', started_at: null, finished_at: null }), []);
    assert.deepEqual(events.map((e) => e.type), ['run:queued']);
  });

  it('gives late subscribers the past events and forgets the run after run:finished', () => {
    const hub = new RunEventHub();
    assert.equal(hub.subscribe('r1', () => undefined), null);
    hub.open('r1');
    hub.publish('r1', queuedEvent('r1', at));
    const seen: string[] = [];
    const sub = hub.subscribe('r1', (e) => seen.push(e.type));
    assert.deepEqual(sub?.past.map((e) => e.type), ['run:queued']);
    hub.publish('r1', { id: 6, type: 'run:finished', data: {} });
    assert.deepEqual(seen, ['run:finished']);
    assert.equal(hub.subscribe('r1', () => undefined), null);
  });
});
