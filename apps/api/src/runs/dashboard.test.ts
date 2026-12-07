import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDashboard, HISTORY } from './dashboard.js';
import type { RunRow } from './runs.controller.js';

let n = 0;
/** A finished run at minute `minute`, with one result per flow. */
function run(minute: number, status: RunRow['status'], flows: [file: string, status: string, name?: string][]): RunRow {
  n += 1;
  const at = new Date(Date.UTC(2026, 11, 1, 9, minute));
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    project_id: 'p',
    environment_name: 'staging',
    status,
    selection: {},
    trigger: 'api',
    schedule_id: null,
    trigger_details: null,
    created_by: 'user:ann',
    queued_at: at,
    started_at: at,
    finished_at: status === 'queued' || status === 'running' ? null : new Date(at.getTime() + 30_000),
    message: null,
    summary: flows.length === 0 ? null : { flows: flows.map(([file, s, name]) => ({ file, flowId: file.replace('.flow.yaml', ''), flowName: name ?? file, status: s })) },
  };
}

const options = { days: 30, since: new Date(Date.UTC(2026, 10, 1)), limited: false, slug: 'payments' };

describe('dashboard (done when for 4.7, logic)', () => {
  // Newest first, as the API reads them.
  const rows = [
    run(50, 'running', []),
    run(40, 'failed', [
      ['payments/cash-out.flow.yaml', 'failed', 'Agent cash-out'],
      ['payments/cash-in.flow.yaml', 'passed', 'Agent cash-in'],
    ]),
    run(30, 'passed', [['payments/cash-out.flow.yaml', 'passed', 'Agent cash-out (old name)']]),
    run(20, 'incomplete', [['loans/disburse.flow.yaml', 'incomplete', 'Loan disbursement']]),
    run(10, 'cancelled', []),
    run(5, 'passed', [
      ['payments/cash-out.flow.yaml', 'passed'],
      ['smoke.flow.yaml', 'passed', 'Smoke'],
    ]),
  ];
  const d = buildDashboard(rows, options);

  it('counts runs by result and works out the run pass rate from finished runs, without cancelled ones', () => {
    assert.equal(d.runs.total, 6);
    assert.deepEqual(d.runs.byStatus, { queued: 0, running: 1, passed: 2, failed: 1, incomplete: 1, cancelled: 1, error: 0 });
    assert.equal(d.runs.passRate, 2 / 4);
    assert.deepEqual(
      d.recent.map((r) => [r.status, r.project.slug]),
      rows.map((r) => [r.status, 'payments']),
    );
  });

  it('gives each business process its pass rate, latest result, last pass and history, by folder then name', () => {
    assert.deepEqual(
      d.processes.map((p) => [p.folder, p.name, p.results, p.passed, p.passRate, p.last.status]),
      [
        ['', 'Smoke', 1, 1, 1, 'passed'],
        ['loans', 'Loan disbursement', 1, 0, 0, 'incomplete'],
        ['payments', 'Agent cash-in', 1, 1, 1, 'passed'],
        ['payments', 'Agent cash-out', 3, 2, 2 / 3, 'failed'],
      ],
    );
    const cashOut = d.processes.find((p) => p.file === 'payments/cash-out.flow.yaml');
    assert.deepEqual(
      cashOut?.history.map((h) => h.status),
      ['failed', 'passed', 'passed'],
      'newest first',
    );
    assert.equal(cashOut?.last.runId, rows[1]?.id);
    assert.equal(cashOut?.lastPassedAt, rows[2]?.finished_at?.toISOString(), 'the most recent pass');
    assert.equal(cashOut?.name, 'Agent cash-out', 'the name in the latest result');
  });

  it('lists the flows whose latest result is not a pass, the most recent first', () => {
    assert.deepEqual(
      d.failing.map((p) => [p.name, p.last.status, p.failedStep]),
      [
        ['Agent cash-out', 'failed', null],
        ['Loan disbursement', 'incomplete', null],
      ],
    );
  });

  it('keeps ten results per flow, and has no pass rate when no run finished', () => {
    const many = Array.from({ length: 14 }, (_, i) => run(59 - i, 'passed', [['a.flow.yaml', i === 0 ? 'failed' : 'passed']]));
    const p = buildDashboard(many, options).processes[0];
    assert.equal(p?.results, 14);
    assert.equal(p?.history.length, HISTORY);
    assert.equal(p?.history[0]?.status, 'failed');
    const empty = buildDashboard([run(1, 'queued', [])], options);
    assert.equal(empty.runs.passRate, null);
    assert.deepEqual([empty.processes, empty.failing], [[], []]);
  });

  it('ignores summaries it cannot read', () => {
    const odd = run(1, 'passed', []);
    odd.summary = { flows: [{ file: 'x.flow.yaml', status: 'skipped' }, { status: 'passed' }, 'nope'] };
    assert.deepEqual(buildDashboard([odd], options).processes, []);
  });
});
