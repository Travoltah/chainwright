import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { aiSteps, checksBody, checksErrors, checksForm, checksText, flowsSource, fromGitNote, gitWords, parseRepository, requestLinkText, repositoryBody, repositoryErrors, repositoryName, saveHint, savedText, shortCommit, type RepositoryView } from './repository.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const linked: RepositoryView = { provider: 'github', owner: 'acme', repo: 'tests', branch: 'main', path: 'flows', commit: SHA, syncedAt: null, syncError: null };

describe('repository form', () => {
  it('reads owner/name and the GitHub addresses people paste', () => {
    for (const input of ['acme/tests', ' acme/tests ', 'https://github.com/acme/tests', 'https://github.com/acme/tests.git', 'github.com/acme/tests/', 'git@github.com:acme/tests.git', 'https://github.com/acme/tests/tree/main/flows']) {
      assert.deepEqual(parseRepository(input), { owner: 'acme', repo: 'tests' }, input);
    }
    assert.deepEqual(parseRepository('https://git.example.com/acme/tests'), { owner: 'acme', repo: 'tests' });
    for (const input of ['', 'acme', 'acme/', '/tests', 'acme/te sts', 'acme/..']) assert.equal(parseRepository(input), undefined, input);
  });

  it('reads GitLab projects in nested groups and the GitLab addresses people paste', () => {
    const nested = { owner: 'acme/qa', repo: 'tests' };
    for (const input of ['acme/qa/tests', 'https://gitlab.com/acme/qa/tests', 'https://gitlab.com/acme/qa/tests.git', 'git@gitlab.com:acme/qa/tests.git', 'https://gitlab.com/acme/qa/tests/-/tree/main/flows', 'https://gitlab.example.com/acme/qa/tests/']) {
      assert.deepEqual(parseRepository(input, 'gitlab'), nested, input);
    }
    assert.deepEqual(parseRepository('acme/tests', 'gitlab'), { owner: 'acme', repo: 'tests' });
    assert.deepEqual(parseRepository('acme/qa/tests'), { owner: 'acme', repo: 'qa' }, 'on GitHub only the first two parts name the repository');
    for (const input of ['acme', 'acme//tests', 'acme/../tests', 'acme/q a/tests']) assert.equal(parseRepository(input, 'gitlab'), undefined, input);
  });

  it('reads Bitbucket workspaces and the Bitbucket addresses people paste', () => {
    for (const input of ['acme/tests', 'https://bitbucket.org/acme/tests', 'https://amina@bitbucket.org/acme/tests.git', 'git@bitbucket.org:acme/tests.git', 'https://bitbucket.org/acme/tests/src/main/flows']) {
      assert.deepEqual(parseRepository(input, 'bitbucket'), { owner: 'acme', repo: 'tests' }, input);
    }
    assert.deepEqual(repositoryBody({ provider: 'bitbucket', repository: 'https://bitbucket.org/acme/tests', branch: '', path: '' }).body, { provider: 'bitbucket', owner: 'acme', repo: 'tests' });
    assert.match(repositoryBody({ provider: 'bitbucket', repository: 'acme', branch: '', path: '' }).errors.fields['repository'] ?? '', /workspace\/name.*Bitbucket address/);
    assert.deepEqual(repositoryErrors(409, { error: { code: 'bitbucket_not_configured', message: 'no Bitbucket' } }).fields, { provider: 'no Bitbucket' });
    assert.deepEqual(gitWords('bitbucket'), { host: 'Bitbucket', request: 'pull request', mark: '#' });
    assert.equal(requestLinkText(3, 'bitbucket'), 'Open pull request #3 on Bitbucket');
  });

  it('sends the chosen host, GitHub when none is chosen', () => {
    assert.deepEqual(repositoryBody({ provider: 'gitlab', repository: 'https://gitlab.com/acme/qa/tests', branch: '', path: 'flows' }).body, { provider: 'gitlab', owner: 'acme/qa', repo: 'tests', path: 'flows' });
    assert.equal(repositoryBody({ repository: 'acme/tests', branch: '', path: '' }).body?.provider, 'github');
    assert.match(repositoryBody({ provider: 'sourcehut', repository: 'acme/tests', branch: '', path: '' }).errors.fields['provider'] ?? '', /GitHub, GitLab or Bitbucket/);
    assert.match(repositoryBody({ provider: 'gitlab', repository: 'acme', branch: '', path: '' }).errors.fields['repository'] ?? '', /group\/name.*GitLab address/);
  });

  it('builds the request, leaving out an empty branch and folder', () => {
    assert.deepEqual(repositoryBody({ repository: 'acme/tests', branch: '', path: '' }).body, { provider: 'github', owner: 'acme', repo: 'tests' });
    assert.deepEqual(repositoryBody({ repository: 'acme/tests', branch: ' release/1 ', path: './flows/' }).body, { provider: 'github', owner: 'acme', repo: 'tests', branch: 'release/1', path: 'flows' });
  });

  it('says what to fix next to each field', () => {
    const r = repositoryBody({ repository: 'not a repo', branch: 'my branch', path: '../outside' });
    assert.equal(r.body, undefined);
    assert.match(r.errors.fields['repository'] ?? '', /owner\/name/);
    assert.match(r.errors.fields['branch'] ?? '', /branch name/);
    assert.match(r.errors.fields['path'] ?? '', /inside the repository/);
    assert.match(repositoryBody({ repository: '', branch: '', path: '' }).errors.fields['repository'] ?? '', /Enter the repository/);
  });

  it("puts the API's answers next to the field they are about", () => {
    const issues = repositoryErrors(400, { error: { message: 'x', details: { issues: [{ field: 'repo', message: 'bad repo' }, { field: 'branch', message: 'bad branch' }, { field: 'other', message: 'odd' }] } } });
    assert.deepEqual(issues, { fields: { repository: 'bad repo', branch: 'bad branch' }, general: ['odd'] });
    assert.deepEqual(repositoryErrors(409, { error: { code: 'repository_path_not_found', message: 'no folder' } }), { fields: { path: 'no folder' }, general: [] });
    assert.deepEqual(repositoryErrors(409, { error: { code: 'app_not_installed', message: 'install it' } }).fields, { repository: 'install it' });
    assert.deepEqual(repositoryErrors(409, { error: { code: 'github_not_configured', message: 'not connected' } }), { fields: { provider: 'not connected' }, general: [] });
    assert.deepEqual(repositoryErrors(409, { error: { code: 'gitlab_not_configured', message: 'no GitLab' } }).fields, { provider: 'no GitLab' });
    assert.deepEqual(repositoryErrors(409, { error: { code: 'token_auth', message: 'token refused' } }).fields, { repository: 'token refused' });
    assert.deepEqual(repositoryErrors(502, {}).general, ['The API answered 502. Try again.']);
  });
});

describe('where flows come from', () => {
  it('names the folder, or the repository, branch and commit', () => {
    assert.deepEqual(flowsSource({ flowsPath: 'payments', repository: null }), { kind: 'folder', text: 'The flows in payments' });
    assert.deepEqual(flowsSource({ flowsPath: 'payments', repository: linked }), { kind: 'git', text: 'The flows in acme/tests/flows on GitHub, branch main, commit 0123456' });
    assert.equal(repositoryName({ ...linked, path: '' }), 'acme/tests');
    assert.equal(flowsSource({ flowsPath: 'payments', repository: { ...linked, provider: 'gitlab', owner: 'acme/qa' } }).text, 'The flows in acme/qa/tests/flows on GitLab, branch main, commit 0123456');
    assert.equal(shortCommit(SHA), '0123456');
  });
});

describe('saves as pull requests', () => {
  const pr = { number: 7, url: 'https://github.com/acme/tests/pull/7', branch: 'chainwright/ann/pay-1a2b', base: 'main' };

  it('says whether a save went to the folder, opened a pull request or added to one', () => {
    assert.equal(savedText('pay.flow.yaml'), 'Saved pay.flow.yaml.');
    assert.equal(savedText('pay.flow.yaml', { ...pr, opened: true }), 'Opened pull request #7 with your change to pay.flow.yaml, into main.');
    assert.equal(savedText('pay.flow.yaml', { ...pr, opened: false }), 'Added your change to pay.flow.yaml to pull request #7.');
  });

  it("uses GitLab's words for a project linked to GitLab", () => {
    assert.deepEqual(gitWords('gitlab'), { host: 'GitLab', request: 'merge request', mark: '!' });
    assert.equal(gitWords(undefined).host, 'GitHub');
    assert.equal(savedText('pay.flow.yaml', { ...pr, opened: true }, 'gitlab'), 'Opened merge request !7 with your change to pay.flow.yaml, into main.');
    assert.equal(requestLinkText(7, 'gitlab'), 'Open merge request !7 on GitLab');
    assert.equal(requestLinkText(7), 'Open pull request #7 on GitHub');
    assert.match(saveHint('pay.flow.yaml', { branch: 'main', provider: 'gitlab' }, null), /opens a merge request into main/);
    assert.match(saveHint(undefined, { branch: 'main', provider: 'gitlab' }, pr), /open merge request !7\./);
    assert.match(fromGitNote('gitlab'), /from GitLab\. Saving a change opens a merge request/);
    assert.equal(checksText(null, 'main', 'gitlab'), 'Off: merge requests into main run no tests.');
    assert.match(checksText({ environment: 'staging', paths: [], tags: [], excludeTags: [], failFast: false }, 'main', 'gitlab'), /^Merge requests into main run every test with staging, and show the result on the merge request\.$/);
  });

  it('explains what saving does under the button', () => {
    assert.match(saveHint('pay.flow.yaml', undefined, null), /changes the test file pay\.flow\.yaml for everyone/);
    assert.match(saveHint('pay.flow.yaml', { branch: 'main' }, null), /opens a pull request into main/);
    assert.match(saveHint(undefined, { branch: 'main' }, pr), /open pull request #7\. Saving adds a commit to it; main changes only when it is merged/);
  });

  it('names the steps the Author wrote that are still written, with its model', () => {
    const written = { a: { status: 'compiled', model: 'nemotron' }, b: { status: 'needs_info' }, c: { status: 'compiled' } };
    assert.deepEqual(aiSteps(written, ['a', 'b', 'c', 'd']), { model: 'nemotron', steps: ['a', 'c'] });
    assert.deepEqual(aiSteps(written, ['c']), { model: 'the AI Author', steps: ['c'] });
    assert.equal(aiSteps(written, ['b', 'd']), undefined);
    assert.equal(aiSteps({}, ['a']), undefined);
  });
});

describe('pull request checks form', () => {
  const empty = { paths: '', tags: '', excludeTags: '', environment: '', failFast: false, parallelFlows: '1' };

  it('starts from the saved checks, or every test with no environment', () => {
    assert.deepEqual(checksForm(null), empty);
    assert.deepEqual(checksForm({ environment: 'staging', paths: ['smoke', 'payments/cash-out.flow.yaml'], tags: ['fast'], excludeTags: ['slow', 'flaky'], failFast: true, parallelFlows: 4 }), {
      paths: 'smoke\npayments/cash-out.flow.yaml',
      tags: 'fast',
      excludeTags: 'slow, flaky',
      environment: 'staging',
      failFast: true,
      parallelFlows: '4',
    });
    assert.equal(checksForm({ environment: null, paths: ['.'], tags: [], excludeTags: [], failFast: false }).paths, '', 'the whole folder shows as empty');
  });

  it('builds the request from lines and commas, and refuses folders outside the tests folder', () => {
    assert.deepEqual(checksBody(empty).body, { tags: [], excludeTags: [], environment: null, failFast: false, parallelFlows: 1 });
    assert.deepEqual(checksBody({ paths: ' smoke/ \n./payments\\cash-out.flow.yaml,  ', tags: 'fast, api', excludeTags: 'slow', environment: ' staging ', failFast: true, parallelFlows: '8' }).body, {
      paths: ['smoke', 'payments/cash-out.flow.yaml'],
      tags: ['fast', 'api'],
      excludeTags: ['slow'],
      environment: 'staging',
      failFast: true,
      parallelFlows: 8,
    });
    const bad = checksBody({ ...empty, paths: '../other' });
    assert.equal(bad.body, undefined);
    assert.match(bad.errors.fields['paths'] ?? '', /inside the tests folder/);
    const tooMany = checksBody({ ...empty, parallelFlows: '17' });
    assert.equal(tooMany.body, undefined);
    assert.match(tooMany.errors.fields['parallelFlows'] ?? '', /from 1 to 16/);
  });

  it("puts the API's answers next to the field they are about", () => {
    assert.deepEqual(checksErrors(404, { error: { code: 'environment_not_found', message: 'No environment "x".' } }).fields, { environment: 'No environment "x".' });
    assert.deepEqual(checksErrors(400, { error: { code: 'no_flows_match', message: 'No *.flow.yaml files found in: missing.' } }).fields, { paths: 'No *.flow.yaml files found in: missing.' });
    assert.deepEqual(checksErrors(400, { error: { message: 'x', details: { issues: [{ field: 'paths.0', message: 'bad path' }, { field: 'odd', message: 'odd' }] } } }), { fields: { paths: 'bad path' }, general: ['odd'] });
    assert.deepEqual(checksErrors(400, { error: { message: 'x', details: { issues: [{ field: 'parallelFlows', message: 'At most 16.' }] } } }).fields, { parallelFlows: 'At most 16.' });
    assert.deepEqual(checksErrors(404, { error: { code: 'no_repository', message: 'Not linked.' } }), { fields: {}, general: ['Not linked.'] });
  });

  it('says what the checks do in one sentence', () => {
    assert.equal(checksText(null, 'main'), 'Off: pull requests into main run no tests.');
    assert.equal(
      checksText({ environment: 'staging', paths: ['smoke'], tags: ['fast'], excludeTags: ['slow'], failFast: false }, 'main'),
      'Pull requests into main run the tests in smoke tagged fast, not slow with staging, and show the result on the pull request.',
    );
    assert.equal(
      checksText({ environment: 'staging', paths: ['.'], tags: [], excludeTags: [], failFast: false, parallelFlows: 4 }, 'main'),
      'Pull requests into main run every test with staging, up to 4 at the same time, and show the result on the pull request.',
    );
    assert.equal(checksText({ environment: null, paths: ['.'], tags: [], excludeTags: [], failFast: false }, 'release'), 'Pull requests into release run every test without an environment, and show the result on the pull request.');
  });
});
