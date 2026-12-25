import { describeTarget } from '@chainwright/flow-schema';
import type { DatasetRunResult } from '../dataset-runner.js';
import type { RunResult, StepResult } from '../runner.js';
import type { SuiteRunResult } from '../suite-runner.js';

function xml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

interface Counts {
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
}

interface Block {
  name: string;
  counts: Counts;
  ms: number;
  timestamp?: string;
  cases: string[];
}

function attrs(c: Counts, ms: number): string {
  return `tests="${c.tests}" failures="${c.failures}" errors="${c.errors}" skipped="${c.skipped}" time="${seconds(ms)}"`;
}

/** How a step healed (`heal: use`, ADR 0048), in one line, or undefined when it did not. */
export function healedLine(s: StepResult): string | undefined {
  const heal = s.heal;
  if (!heal?.used || !heal.candidate) return undefined;
  const how = heal.carried ? 'healed earlier in this run' : `match ${heal.candidate.score}`;
  return `Action ${heal.action + 1}: ${describeTarget(heal.from)} was missing; used ${heal.candidate.description} instead (${how})`;
}

function testcase(classPrefix: string, s: StepResult): string {
  const name = s.label ? `${s.id}: ${s.label}` : s.id;
  const healed = healedLine(s);
  // CI shows that a test passed only through a heal: a `healed` property and a line in system-out.
  const props = healed ? `\n      <properties><property name="healed" value="${xml(healed)}"/></properties>` : '';
  const out = healed ? `\n      <system-out>${xml(`Healed. ${healed}`)}</system-out>` : '';
  const open = `    <testcase classname="${xml(`${classPrefix}.${s.phase}`)}" name="${xml(name)}" time="${seconds(s.durationMs)}">${props}`;
  const msg = xml(s.message ?? '');
  const details = xml(
    [s.message ?? '', ...s.assertions.filter((a) => !a.pass).map((a) => `- ${a.message}`)].filter(Boolean).join('\n'),
  );
  switch (s.status) {
    case 'passed':
      return healed ? `${open}${out}\n    </testcase>` : `${open}</testcase>`;
    case 'failed':
      return `${open}\n      <failure message="${msg}">${details}</failure>${out}\n    </testcase>`;
    case 'error':
      return `${open}\n      <error message="${msg}">${details}</error>${out}\n    </testcase>`;
    case 'skipped':
    case 'not_compiled':
      return `${open}\n      <skipped message="${msg}"/>${out}\n    </testcase>`;
  }
}

function runBlock(name: string, classPrefix: string, result: RunResult): Block {
  const steps = result.steps;
  const block: Block = {
    name,
    ms: result.durationMs,
    timestamp: result.startedAt,
    counts: {
      tests: steps.length,
      failures: steps.filter((s) => s.status === 'failed').length,
      errors: steps.filter((s) => s.status === 'error').length,
      skipped: steps.filter((s) => s.status === 'skipped' || s.status === 'not_compiled').length,
    },
    cases: steps.map((s) => testcase(classPrefix, s)),
  };
  // A run that failed before its first step (no free pool row) is one error case, so CI shows why.
  if (!result.error) return block;
  const msg = xml(result.error);
  block.counts.tests += 1;
  block.counts.errors += 1;
  block.cases.unshift(`    <testcase classname="${xml(`${classPrefix}.start`)}" name="Start the run" time="${seconds(result.durationMs)}">\n      <error message="${msg}">${msg}</error>\n    </testcase>`);
  return block;
}

function isDataset(input: object): input is DatasetRunResult {
  return Array.isArray((input as DatasetRunResult).rows);
}

function isSuite(input: object): input is SuiteRunResult {
  return Array.isArray((input as SuiteRunResult).flows);
}

function flowBlocks(input: RunResult | DatasetRunResult): Block[] {
  return isDataset(input)
    ? input.rows.map((r) => runBlock(`${input.flowName} [${r.label}]`, `${input.flowId}.row${r.row}`, r.result))
    : [runBlock(input.flowName, input.flowId, input)];
}

function suiteBlocks(suite: SuiteRunResult): Block[] {
  const blocks = suite.flows.flatMap((f) => flowBlocks(f.result));
  if (suite.problems.length) {
    blocks.push({
      name: 'Flow files that could not run',
      ms: 0,
      counts: { tests: suite.problems.length, failures: 0, errors: suite.problems.length, skipped: 0 },
      cases: suite.problems.map(
        (p) =>
          `    <testcase classname="chainwright.files" name="${xml(p.file)}" time="0.000">\n      <error message="${xml(p.message)}">${xml(p.message)}</error>\n    </testcase>`,
      ),
    });
  }
  if (suite.notRun.length) {
    blocks.push({
      name: 'Not run (stopped by --fail-fast or a cancellation)',
      ms: 0,
      counts: { tests: suite.notRun.length, failures: 0, errors: 0, skipped: suite.notRun.length },
      cases: suite.notRun.map(
        (f) =>
          `    <testcase classname="chainwright.files" name="${xml(f)}" time="0.000">\n      <skipped message="Not run because an earlier flow failed"/>\n    </testcase>`,
      ),
    });
  }
  return blocks;
}

/**
 * JUnit XML that Jenkins, GitHub Actions, GitLab and Azure DevOps can display.
 * One <testsuite> per flow run; a dataset run has one per row; a suite run has one per flow (and row),
 * plus suites for flow files that could not run and flows skipped by --fail-fast or a cancellation.
 * Each <testsuite> carries the run's seed as the property `chainwright.seed` (ADR 0047), so a rerun can use it.
 */
export function toJUnitXml(input: RunResult | DatasetRunResult | SuiteRunResult): string {
  const blocks = isSuite(input) ? suiteBlocks(input) : flowBlocks(input);
  const total = blocks.reduce<Counts>(
    (t, b) => ({
      tests: t.tests + b.counts.tests,
      failures: t.failures + b.counts.failures,
      errors: t.errors + b.counts.errors,
      skipped: t.skipped + b.counts.skipped,
    }),
    { tests: 0, failures: 0, errors: 0, skipped: 0 },
  );
  const suiteName = isSuite(input) ? input.name : 'chainwright';
  const seed = input.seed;
  const properties = seed ? [`    <properties>\n      <property name="chainwright.seed" value="${xml(seed)}"/>\n    </properties>`] : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${xml(suiteName)}" ${attrs(total, input.durationMs)}>`,
    ...blocks.flatMap((b) => [
      `  <testsuite name="${xml(b.name)}" ${attrs(b.counts, b.ms)}${b.timestamp ? ` timestamp="${xml(b.timestamp)}"` : ''}>`,
      ...properties,
      ...b.cases,
      '  </testsuite>',
    ]),
    '</testsuites>',
    '',
  ].join('\n');
}
