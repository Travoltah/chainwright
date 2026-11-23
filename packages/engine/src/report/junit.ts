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

function testcase(flowId: string, s: StepResult): string {
  const name = s.label ? `${s.id}: ${s.label}` : s.id;
  const open = `    <testcase classname="${xml(`${flowId}.${s.phase}`)}" name="${xml(name)}" time="${seconds(s.durationMs)}">`;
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

/** JUnit XML that Jenkins, GitHub Actions, GitLab and Azure DevOps can display. */
export function toJUnitXml(result: RunResult): string {
  const count = (pred: (s: StepResult) => boolean): number => result.steps.filter(pred).length;
  const attrs = (extra: string): string =>
    `tests="${result.steps.length}" failures="${count((s) => s.status === 'failed')}" errors="${count((s) => s.status === 'error')}" skipped="${count((s) => s.status === 'skipped' || s.status === 'not_compiled')}" time="${seconds(result.durationMs)}"${extra}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="chainwright" ${attrs('')}>`,
    `  <testsuite name="${xml(result.flowName)}" ${attrs(` timestamp="${xml(result.startedAt)}"`)}>`,
    ...result.steps.map((s) => testcase(result.flowId, s)),
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}
