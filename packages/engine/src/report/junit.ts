import type { DatasetRunResult } from '../dataset-runner.js';
import type { RunResult, StepResult } from '../runner.js';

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

function testcase(classPrefix: string, s: StepResult): string {
  const name = s.label ? `${s.id}: ${s.label}` : s.id;
  const open = `    <testcase classname="${xml(`${classPrefix}.${s.phase}`)}" name="${xml(name)}" time="${seconds(s.durationMs)}">`;
  const msg = xml(s.message ?? '');
  const details = xml(
    [s.message ?? '', ...s.assertions.filter((a) => !a.pass).map((a) => `- ${a.message}`)].filter(Boolean).join('\n'),
  );
  switch (s.status) {
    case 'passed':
      return `${open}</testcase>`;
    case 'failed':
      return `${open}\n      <failure message="${msg}">${details}</failure>\n    </testcase>`;
    case 'error':
      return `${open}\n      <error message="${msg}">${details}</error>\n    </testcase>`;
    case 'skipped':
    case 'not_compiled':
      return `${open}\n      <skipped message="${msg}"/>\n    </testcase>`;
  }
}

interface Counts {
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
}

function count(steps: StepResult[]): Counts {
  return {
    tests: steps.length,
    failures: steps.filter((s) => s.status === 'failed').length,
    errors: steps.filter((s) => s.status === 'error').length,
    skipped: steps.filter((s) => s.status === 'skipped' || s.status === 'not_compiled').length,
  };
}

function attrs(c: Counts, ms: number): string {
  return `tests="${c.tests}" failures="${c.failures}" errors="${c.errors}" skipped="${c.skipped}" time="${seconds(ms)}"`;
}

function suite(name: string, classPrefix: string, result: RunResult): string[] {
  return [
    `  <testsuite name="${xml(name)}" ${attrs(count(result.steps), result.durationMs)} timestamp="${xml(result.startedAt)}">`,
    ...result.steps.map((s) => testcase(classPrefix, s)),
    '  </testsuite>',
  ];
}

function isDataset(input: RunResult | DatasetRunResult): input is DatasetRunResult {
  return Array.isArray((input as DatasetRunResult).rows);
}

/**
 * JUnit XML that Jenkins, GitHub Actions, GitLab and Azure DevOps can display.
 * A dataset run becomes one <testsuite> per row, named "<flow> [<row label>]".
 */
export function toJUnitXml(input: RunResult | DatasetRunResult): string {
  const suites = isDataset(input)
    ? input.rows.map((r) => ({ name: `${input.flowName} [${r.label}]`, prefix: `${input.flowId}.row${r.row}`, result: r.result }))
    : [{ name: input.flowName, prefix: input.flowId, result: input }];
  const all = suites.flatMap((s) => s.result.steps);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="chainwright" ${attrs(count(all), input.durationMs)}>`,
    ...suites.flatMap((s) => suite(s.name, s.prefix, s.result)),
    '</testsuites>',
    '',
  ].join('\n');
}
