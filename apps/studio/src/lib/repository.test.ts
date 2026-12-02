import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { flowsSource, parseRepository, repositoryBody, repositoryErrors, repositoryName, shortCommit, type RepositoryView } from './repository.ts';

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

  it('builds the request, leaving out an empty branch and folder', () => {
    assert.deepEqual(repositoryBody({ repository: 'acme/tests', branch: '', path: '' }).body, { owner: 'acme', repo: 'tests' });
    assert.deepEqual(repositoryBody({ repository: 'acme/tests', branch: ' release/1 ', path: './flows/' }).body, { owner: 'acme', repo: 'tests', branch: 'release/1', path: 'flows' });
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
    assert.deepEqual(repositoryErrors(409, { error: { code: 'github_not_configured', message: 'not connected' } }), { fields: {}, general: ['not connected'] });
    assert.deepEqual(repositoryErrors(502, {}).general, ['The API answered 502. Try again.']);
  });
});

describe('where flows come from', () => {
  it('names the folder, or the repository, branch and commit', () => {
    assert.deepEqual(flowsSource({ flowsPath: 'payments', repository: null }), { kind: 'folder', text: 'The flows in payments' });
    assert.deepEqual(flowsSource({ flowsPath: 'payments', repository: linked }), { kind: 'git', text: 'The flows in acme/tests/flows on GitHub, branch main, commit 0123456' });
    assert.equal(repositoryName({ ...linked, path: '' }), 'acme/tests');
    assert.equal(shortCommit(SHA), '0123456');
  });
});
