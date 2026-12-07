import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { jiraBody, jiraErrors, jiraForm, jiraText, type JiraView } from './jira.ts';
import { defectText } from './runs.ts';

const view: JiraView = { site: 'https://acme.atlassian.net', projectKey: 'PAY', issueType: 'Bug', email: 'qa@acme.example', tokenSecret: 'jira_api_token', labels: ['regression', 'smoke'], since: '2026-12-07T10:00:00Z' };
const form = { site: 'acme.atlassian.net', projectKey: 'pay', issueType: '', email: ' qa@acme.example ', tokenSecret: '', labels: 'regression, smoke' };

describe('Jira form', () => {
  it('starts empty with Bug and the default secret, or from the link', () => {
    assert.deepEqual(jiraForm(null), { site: '', projectKey: '', issueType: 'Bug', email: '', tokenSecret: 'jira_api_token', labels: '' });
    assert.deepEqual(jiraForm(view), { site: 'https://acme.atlassian.net', projectKey: 'PAY', issueType: 'Bug', email: 'qa@acme.example', tokenSecret: 'jira_api_token', labels: 'regression, smoke' });
  });

  it('builds the request from what people type: a bare site, a lower-case key, a page link', () => {
    assert.deepEqual(jiraBody(form).body, { site: 'https://acme.atlassian.net', projectKey: 'PAY', issueType: 'Bug', email: 'qa@acme.example', tokenSecret: 'jira_api_token', labels: ['regression', 'smoke'] });
    assert.equal(jiraBody({ ...form, site: 'https://acme.atlassian.net/jira/software/projects/PAY/boards/1' }).body?.['site'], 'https://acme.atlassian.net');
  });

  it('says what to fix next to each field', () => {
    const r = jiraBody({ site: '', projectKey: 'PAY-12', issueType: 'Bug', email: 'qa', tokenSecret: 'Jira Token', labels: 'two words' });
    assert.equal(r.body, undefined);
    assert.match(r.errors.fields['site'] ?? '', /Enter the Jira site/);
    assert.match(r.errors.fields['projectKey'] ?? '', /PAY in PAY-12/);
    assert.match(r.errors.fields['email'] ?? '', /email address/);
    assert.match(r.errors.fields['tokenSecret'] ?? '', /lower-case/);
    assert.match(r.errors.fields['labels'] ?? '', /spaces/);
  });

  it("puts the API's answers next to the field they are about", () => {
    assert.deepEqual(jiraErrors(409, { error: { code: 'jira_token_missing', message: 'Set it.' } }).fields, { tokenSecret: 'Set it.' });
    assert.deepEqual(jiraErrors(409, { error: { code: 'jira_project_not_found', message: 'No PAY.' } }).fields, { projectKey: 'No PAY.' });
    assert.deepEqual(jiraErrors(409, { error: { code: 'jira_issue_type', message: 'No Epic.' } }).fields, { issueType: 'No Epic.' });
    assert.deepEqual(jiraErrors(400, { error: { message: 'x', details: { issues: [{ field: 'site', message: 'bad site' }, { field: 'odd', message: 'odd' }] } } }), { fields: { site: 'bad site' }, general: ['odd'] });
    assert.deepEqual(jiraErrors(409, { error: { code: 'jira_permission', message: 'No permission.' } }), { fields: {}, general: ['No permission.'] });
  });

  it('says where failed runs go, and what happened to each failing test', () => {
    assert.equal(jiraText(null), 'Off: failed runs file no Jira issues.');
    assert.match(jiraText(view), /^Each failing test of a failed run is filed in PAY on acme\.atlassian\.net as a Bug/);
    const d = { test: 'smoke/a.flow.yaml', issueKey: 'PAY-3', url: 'https://acme.atlassian.net/browse/PAY-3', error: null };
    assert.equal(defectText({ ...d, state: 'filed', commented: false }), 'Filed as PAY-3 for smoke/a.flow.yaml');
    assert.equal(defectText({ ...d, state: 'filed', commented: true }), 'Added to the open issue PAY-3 for smoke/a.flow.yaml');
    assert.equal(defectText({ ...d, issueKey: null, state: 'filing', commented: false }), 'Filing smoke/a.flow.yaml in Jira…');
    assert.match(defectText({ ...d, state: 'filing', commented: false, error: 'HTTP 503' }), /being tried again \(HTTP 503\)/);
    assert.equal(defectText({ ...d, state: 'failed', commented: false, error: 'No such issue type.' }), 'Not filed for smoke/a.flow.yaml: No such issue type.');
  });
});
