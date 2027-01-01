import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pullRequestRun } from '../runs/runs.controller.js';
import { checkContext, finalStatus } from './checks.js';

const summary = (flows: string[], problems = 0) => ({ flows: flows.map((status) => ({ status })), problems: Array.from({ length: problems }, () => ({})) });

describe('pull request check results', () => {
  it('says how a finished run went, in a commit status GitHub can show', () => {
    assert.deepEqual(finalStatus({ status: 'passed', summary: summary(['passed']), message: null }), { state: 'success', description: 'The test passed.' });
    assert.deepEqual(finalStatus({ status: 'passed', summary: summary(['passed', 'passed', 'passed']), message: null }), { state: 'success', description: 'All 3 tests passed.' });
    assert.deepEqual(finalStatus({ status: 'failed', summary: summary(['passed', 'failed', 'passed'], 1), message: null }), { state: 'failure', description: '2 of 4 tests failed.' });
    assert.deepEqual(finalStatus({ status: 'incomplete', summary: summary(['incomplete', 'passed']), message: null }), {
      state: 'failure',
      description: 'The run is incomplete: 1 of 2 tests have steps that are not written yet.',
    });
    assert.deepEqual(finalStatus({ status: 'cancelled', summary: null, message: null }), { state: 'error', description: 'The run was cancelled before it finished.' });
    assert.deepEqual(finalStatus({ status: 'error', summary: null, message: 'The worker stopped.' }), { state: 'error', description: 'The run could not finish: The worker stopped.' });
  });

  it('names the check after the project, and reads the pull request of a run', () => {
    assert.equal(checkContext('payments'), 'chainwright/payments');
    const details = { repository: 'acme/t', number: 4, title: 'Fix', url: 'https://github.com/acme/t/pull/4', commit: 'a'.repeat(40), author: 'amina' };
    assert.deepEqual(pullRequestRun('pull_request', details), { provider: 'github', ...details }, 'runs from before GitLab were GitHub pull requests');
    assert.equal(pullRequestRun('pull_request', { ...details, provider: 'gitlab' })?.provider, 'gitlab');
    assert.equal(pullRequestRun('api', details), null);
    assert.equal(pullRequestRun('pull_request', null), null);
    assert.equal(pullRequestRun('pull_request', { number: 'x' }), null);
  });
});
