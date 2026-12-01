import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { annotate, baseName, filterFlows, flowHref, folderOf, groupByFolder, groupByTag, statusOf, tagCounts, yamlTokens, type FlowListing, type Issue } from './flows.js';

const flow = (file: string, name: string, tags: string[], issues: Issue[] = []): FlowListing => ({ file, id: baseName(file), name, tags, channels: ['api'], steps: 2, rows: null, issues });
const warning: Issue = { level: 'warning', path: 'data', message: 'Row 2 lacks msisdn', line: 4 };
const FLOWS: FlowListing[] = [
  flow('public-api-smoke.flow.yaml', 'Public API smoke', ['smoke', 'example']),
  flow('payments/cash-out.flow.yaml', 'Agent cash-out', ['payments', 'smoke'], [warning]),
  flow('payments/refunds/refund.flow.yaml', 'Refund', ['payments']),
  { file: 'payments/broken.flow.yaml', invalid: 'steps: Expected array', issues: [{ level: 'error', path: 'steps', message: 'Expected array', line: 3 }] },
  flow('web-smoke.flow.yaml', 'Web smoke', []),
];

describe('tests list', () => {
  it('groups flows by folder, the top folder first (done when)', () => {
    assert.deepEqual(
      groupByFolder(FLOWS).map((g) => [g.key, g.flows.map((f) => f.file)]),
      [
        ['', ['public-api-smoke.flow.yaml', 'web-smoke.flow.yaml']],
        ['payments', ['payments/cash-out.flow.yaml', 'payments/broken.flow.yaml']],
        ['payments/refunds', ['payments/refunds/refund.flow.yaml']],
      ],
    );
    assert.equal(folderOf('a/b/c.flow.yaml'), 'a/b');
    assert.equal(baseName('a/b/c.flow.yaml'), 'c');
  });

  it('groups flows by tag, a flow in each of its tags, untagged and broken ones last (done when)', () => {
    assert.deepEqual(
      groupByTag(FLOWS).map((g) => [g.key, g.flows.length]),
      [
        ['example', 1],
        ['payments', 2],
        ['smoke', 2],
        ['', 2],
      ],
    );
    assert.deepEqual(groupByTag(FLOWS, 'payments').map((g) => g.key), ['payments'], 'a chosen tag shows only its group');
    assert.deepEqual(tagCounts(FLOWS).slice(0, 2), [
      { tag: 'payments', count: 2 },
      { tag: 'smoke', count: 2 },
    ]);
  });

  it('filters by tag and by every search word', () => {
    assert.deepEqual(filterFlows(FLOWS, { tag: 'payments' }).map((f) => f.file), ['payments/cash-out.flow.yaml', 'payments/refunds/refund.flow.yaml']);
    assert.deepEqual(filterFlows(FLOWS, { q: 'CASH agent' }).map((f) => f.file), ['payments/cash-out.flow.yaml']);
    assert.deepEqual(filterFlows(FLOWS, { q: 'broken' }).map((f) => f.file), ['payments/broken.flow.yaml'], 'broken flows are found by file');
    assert.deepEqual(filterFlows(FLOWS, { q: 'expected' }), [], 'but not by their error message');
    assert.equal(filterFlows(FLOWS, { tag: 'payments', q: 'web' }).length, 0);
  });

  it('says whether a flow is ready, has warnings or is broken', () => {
    assert.deepEqual(statusOf(FLOWS[0] as FlowListing), { label: 'Ready', tone: 'good' });
    assert.deepEqual(statusOf(FLOWS[1] as FlowListing), { label: '1 warning', tone: 'warn' });
    assert.deepEqual(statusOf(FLOWS[3] as FlowListing), { label: 'Broken: 1 error', tone: 'bad' });
  });

  it('links to a flow with each part of its path encoded', () => {
    assert.equal(flowHref('payments', 'agents/cash out.flow.yaml'), '/projects/payments/tests/agents/cash%20out.flow.yaml');
  });
});

describe('flow view', () => {
  it('attaches each issue to its YAML line, and keeps the rest for the top (done when)', () => {
    const { lines, unplaced } = annotate('flow: X\r\nid: x\nsteps: 3\n', [
      { level: 'error', path: 'steps', message: 'Expected array', line: 3 },
      { level: 'warning', path: '', message: 'Whole file', line: null },
      { level: 'warning', path: 'x', message: 'Past the end', line: 99 },
    ]);
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[2]?.issues.map((i) => i.message), ['Expected array']);
    assert.deepEqual(unplaced.map((i) => i.message), ['Whole file', 'Past the end']);
  });

  it('colours keys, list dashes and comments, and leaves values alone', () => {
    const kinds = (line: string) => yamlTokens(line).map((t) => `${t.kind}:${t.text}`);
    assert.deepEqual(kinds('  - id: withdraw # first'), ['plain:  ', 'dash:- ', 'key:id', 'plain::', 'plain: withdraw ', 'comment:# first']);
    assert.deepEqual(kinds('    url: "${env.api}/#/x"'), ['plain:    ', 'key:url', 'plain::', 'plain: "${env.api}/#/x"']);
    assert.deepEqual(kinds('# a comment'), ['comment:# a comment']);
    assert.deepEqual(kinds('  - "*123#"'), ['plain:  ', 'dash:- ', 'plain:"*123#"']);
    assert.deepEqual(kinds('steps:'), ['key:steps', 'plain::']);
    assert.equal(yamlTokens('  url: https://x.example/a').map((t) => t.text).join(''), '  url: https://x.example/a', 'nothing is lost');
  });
});
