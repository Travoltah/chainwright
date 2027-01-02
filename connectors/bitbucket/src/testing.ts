/**
 * A stand-in for Bitbucket Cloud in tests (no network, no real Bitbucket): the REST calls the connector makes, under
 * `/2.0`, answered from local bare repositories that tests commit to, with one access token. It also builds the
 * bodies of the webhooks Bitbucket would send. Exported as `@chainwright/bitbucket/testing`; not used by the services.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { labelsIn } from './client.js';

/** A pull request the stand-in holds. */
export interface FakePullRequest {
  id: number;
  title: string;
  description: string;
  source: string;
  target: string;
  state: 'OPEN' | 'MERGED' | 'DECLINED';
  author: string;
}

/** A build status the stand-in was sent, in Bitbucket's words. Each one is kept, oldest first. */
export interface FakeBitbucketStatus {
  key: string;
  name: string;
  state: string;
  description: string;
  url: string;
}

export interface FakeBitbucket {
  /** REST base, http://127.0.0.1:<port>/2.0. */
  apiUrl: string;
  /** file:// base the repositories are cloned from. */
  gitUrl: string;
  /** The access token the stand-in takes. */
  token: string;
  /** Every request, as "METHOD /path" (the path as sent, still encoded). */
  calls: string[];
  /** Adds `workspace/slug` with these files on its main branch; returns the commit. */
  addRepository(fullName: string, files: Record<string, string>, options?: { mainBranch?: string }): string;
  /** The repository's UUID, with its braces, as Bitbucket writes it. */
  uuid(fullName: string): string;
  /** Commits files (null deletes one) to a branch, creating it from the main branch if needed; returns the commit. */
  commit(fullName: string, files: Record<string, string | null>, options?: { branch?: string; message?: string }): string;
  fileAt(fullName: string, branch: string, path: string): string | undefined;
  /** The commit messages on a branch, newest first. */
  log(fullName: string, branch: string): string[];
  head(fullName: string, branch: string): string;
  pullRequests(fullName: string): FakePullRequest[];
  /** The labels on a pull request's `Labels:` line. */
  labels(fullName: string, id: number): string[];
  /** Opens a pull request from an existing branch, as someone working on Bitbucket would. */
  openPullRequest(fullName: string, pr: { source: string; target?: string; title?: string; author?: string }): FakePullRequest;
  closePullRequest(fullName: string, id: number, options?: { merged?: boolean }): void;
  statuses(fullName: string, sha: string): FakeBitbucketStatus[];
  /**
   * The body of a `pullrequest:*` webhook now; `event` is the X-Event-Key (default `pullrequest:created`). `fork` makes
   * the source that repository. Bitbucket itself sends the head commit's 12-character short hash; `shortHash` does too.
   */
  pullRequestEvent(fullName: string, id: number, event?: string, options?: { fork?: string; shortHash?: boolean }): Record<string, unknown>;
  /** The body of a `repo:push` webhook for the branch as it is now; `deleted` says the branch was deleted. */
  pushEvent(fullName: string, branch: string, options?: { deleted?: boolean }): Record<string, unknown>;
  close(): Promise<void>;
}

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid', GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
}

const tryGit = (cwd: string, args: string[]): string | undefined => {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
};

interface Repo {
  uuid: string;
  fullName: string;
  mainBranch: string;
  bare: string;
  work: string;
}

/** Starts the stand-in on a free local port. */
export async function startFakeBitbucket(options: { token?: string } = {}): Promise<FakeBitbucket> {
  const token = options.token ?? `bbat-test-${Math.random().toString(36).slice(2)}`;
  const root = mkdtempSync(join(tmpdir(), 'cw-fake-bitbucket-'));
  const repos = new Map<string, Repo>();
  const calls: string[] = [];
  const prs = new Map<string, FakePullRequest[]>();
  const statuses = new Map<string, FakeBitbucketStatus[]>();

  const branchExists = (bare: string, branch: string): boolean => tryGit(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== undefined;
  const objectType = (bare: string, ref: string, path: string): string | undefined => tryGit(bare, ['cat-file', '-t', `${ref}:${path}`]);
  const isCommit = (bare: string, sha: string): boolean => /^[0-9a-f]{40}$/.test(sha) && tryGit(bare, ['cat-file', '-t', sha]) === 'commit';
  const html = (r: Repo, id: number) => `https://bitbucket.example/${r.fullName}/pull-requests/${id}`;
  const prJson = (r: Repo, p: FakePullRequest) => ({
    id: p.id,
    title: p.title,
    description: p.description,
    state: p.state,
    links: { html: { href: html(r, p.id) } },
    source: { branch: { name: p.source } },
    destination: { branch: { name: p.target } },
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks)).catch((err: unknown) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { message: err instanceof Error ? err.message : String(err) } }));
      });
    });
  });
  const handle = async (req: IncomingMessage, res: ServerResponse, raw: Buffer): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const error = (status: number, message: string) => json(status, { type: 'error', error: { message } });
    if (req.headers.authorization !== `Bearer ${token}`) return error(401, 'Token is invalid or not supported for this endpoint.');
    // Each segment decoded on its own, so an encoded branch or UUID stays one segment.
    const path = url.pathname.split('/').map(decodeURIComponent);
    if (path[1] !== '2.0') return error(404, 'Resource not found');
    const [, , what, workspace, key, section, ...rest] = path;

    if (req.method === 'GET' && what === 'user' && workspace === undefined) return json(200, { display_name: 'Chainwright (test)', nickname: 'chainwright-bot' });
    if (what !== 'repositories' || !workspace || !key) return error(404, 'Resource not found');
    const r = [...repos.values()].find((x) => x.fullName.split('/')[0] === workspace && (x.fullName === `${workspace}/${key}` || x.uuid === key));
    if (!r) return error(404, `Repository ${workspace}/${key} not found`);
    if (section === undefined && req.method === 'GET') {
      return json(200, { uuid: r.uuid, full_name: r.fullName, is_private: true, mainbranch: { name: r.mainBranch, type: 'branch' } });
    }

    if (section === 'refs' && rest[0] === 'branches') {
      const name = rest.slice(1).join('/');
      if (req.method === 'GET' && name) {
        const sha = tryGit(r.bare, ['rev-parse', '--verify', `refs/heads/${name}^{commit}`]);
        return sha ? json(200, { name, target: { hash: sha } }) : error(404, `Branch "${name}" not found`);
      }
      if (req.method === 'POST' && !name) {
        const input = JSON.parse(raw.toString('utf8') || '{}') as { name?: string; target?: { hash?: string } };
        if (!input.name || branchExists(r.bare, input.name)) return error(400, `Branch "${input.name ?? ''}" already exists`);
        if (!input.target?.hash || !isCommit(r.bare, input.target.hash)) return error(400, 'Target commit not found');
        git(r.bare, ['update-ref', `refs/heads/${input.name}`, input.target.hash]);
        return json(201, { name: input.name, target: { hash: input.target.hash } });
      }
    }
    if (section === 'src' && req.method === 'GET' && rest.length >= 2) {
      const [commit, ...file] = rest;
      const filePath = file.join('/');
      if (!commit || !isCommit(r.bare, commit)) return error(404, 'Commit not found');
      const type = objectType(r.bare, commit, filePath);
      if (!type) return error(404, 'No such file or directory');
      if (url.searchParams.get('format') === 'meta') return json(200, { path: filePath, type: type === 'blob' ? 'commit_file' : 'commit_directory', commit: { hash: commit } });
      if (type !== 'blob') return json(200, { values: [] });
      const content = execFileSync('git', ['cat-file', 'blob', `${commit}:${filePath}`], { cwd: r.bare, env: GIT_ENV, windowsHide: true });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(content);
      return;
    }
    if (section === 'filehistory' && req.method === 'GET' && rest.length >= 2) {
      const [commit, ...file] = rest;
      if (!commit || !isCommit(r.bare, commit)) return error(404, 'Commit not found');
      const last = tryGit(r.bare, ['log', '-1', '--format=%H', commit, '--', file.join('/')]);
      return json(200, { values: last ? [{ commit: { hash: last } }] : [] });
    }
    if (section === 'src' && req.method === 'POST' && rest.length === 0) {
      const form = await new Response(new Uint8Array(raw), { headers: { 'content-type': String(req.headers['content-type'] ?? '') } }).formData();
      const branch = String(form.get('branch') ?? r.mainBranch);
      const parents = String(form.get('parents') ?? '');
      const files: Record<string, string> = {};
      for (const [name, value] of form.entries()) {
        if (['branch', 'message', 'parents', 'author'].includes(name)) continue;
        files[name] = typeof value === 'string' ? value : await value.text();
      }
      if (branchExists(r.bare, branch) && parents && !parents.split(',').includes(fake.head(r.fullName, branch))) {
        return error(409, `Branch "${branch}" has moved: its head is not one of the parents`);
      }
      const sha = fake.commit(r.fullName, files, { branch, message: String(form.get('message') ?? 'Update') });
      res.writeHead(201, { location: `https://api.bitbucket.example/2.0/repositories/${r.fullName}/commit/${sha}` });
      res.end();
      return;
    }
    if (section === 'pullrequests') {
      const list = prs.get(r.fullName) ?? [];
      if (rest.length === 0 && req.method === 'POST') {
        const input = JSON.parse(raw.toString('utf8') || '{}') as { title?: string; description?: string; source?: { branch?: { name?: string } }; destination?: { branch?: { name?: string } } };
        const source = input.source?.branch?.name ?? '';
        const target = input.destination?.branch?.name ?? r.mainBranch;
        if (!branchExists(r.bare, source) || !branchExists(r.bare, target)) return error(400, 'Invalid source or destination branch');
        const p: FakePullRequest = { id: list.length + 1, title: input.title ?? '', description: input.description ?? '', source, target, state: 'OPEN', author: 'chainwright-bot' };
        prs.set(r.fullName, [...list, p]);
        return json(201, prJson(r, p));
      }
      const p = list.find((x) => x.id === Number(rest[0]));
      if (!p || rest.length !== 1) return error(404, 'Pull request not found');
      if (req.method === 'GET') return json(200, prJson(r, p));
      if (req.method === 'PUT') {
        const input = JSON.parse(raw.toString('utf8') || '{}') as { title?: string; description?: string };
        if (input.title !== undefined) p.title = input.title;
        if (input.description !== undefined) p.description = input.description;
        return json(200, prJson(r, p));
      }
    }
    if (section === 'commit' && rest.length === 1 && req.method === 'GET') {
      const full = /^[0-9a-f]{7,40}$/.test(rest[0] ?? '') ? tryGit(r.bare, ['rev-parse', '--verify', '--quiet', `${rest[0]}^{commit}`]) : undefined;
      return full ? json(200, { hash: full, type: 'commit' }) : error(404, `Commit ${rest[0] ?? ''} not found`);
    }
    if (section === 'commit' && rest[1] === 'statuses' && rest[2] === 'build' && req.method === 'POST') {
      const sha = rest[0] ?? '';
      if (!isCommit(r.bare, sha)) return error(404, `Commit ${sha} not found`);
      const input = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
      const state = String(input['state'] ?? '');
      if (!['INPROGRESS', 'SUCCESSFUL', 'FAILED', 'STOPPED'].includes(state)) return error(400, 'state: not a valid choice');
      const key2 = String(input['key'] ?? '');
      if (!key2 || key2.length > 40) return error(400, 'key: at most 40 characters');
      if (typeof input['url'] !== 'string' || !input['url']) return error(400, 'url: this field is required');
      const status: FakeBitbucketStatus = { key: key2, name: String(input['name'] ?? key2), state, description: String(input['description'] ?? ''), url: input['url'] };
      const at = `${r.fullName}@${sha}`;
      statuses.set(at, [...(statuses.get(at) ?? []), status]);
      return json(201, { ...status, type: 'build' });
    }
    error(404, 'Resource not found');
  };
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const write = (work: string, files: Record<string, string | null>) => {
    for (const [file, content] of Object.entries(files)) {
      const target = join(work, file);
      if (content === null) rmSync(target, { force: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
    }
  };
  const repo = (fullName: string): Repo => {
    const r = repos.get(fullName);
    if (!r) throw new Error(`No fake Bitbucket repository ${fullName}`);
    return r;
  };
  const pullRequest = (fullName: string, id: number): FakePullRequest => {
    const p = (prs.get(fullName) ?? []).find((x) => x.id === id);
    if (!p) throw new Error(`No pull request #${id} in ${fullName}`);
    return p;
  };
  const account = (name: string) => ({ display_name: name, nickname: name, type: 'user' });

  const fake: FakeBitbucket = {
    apiUrl: `http://127.0.0.1:${port}/2.0`,
    gitUrl: pathToFileURL(join(root, 'git')).href,
    token,
    calls,
    addRepository(fullName, files, opts = {}) {
      if (fullName.split('/').length !== 2) throw new Error(`A Bitbucket repository is workspace/slug, not ${fullName}`);
      const mainBranch = opts.mainBranch ?? 'main';
      const bare = join(root, 'git', `${fullName}.git`);
      const work = join(root, 'work', fullName);
      mkdirSync(bare, { recursive: true });
      mkdirSync(work, { recursive: true });
      git(bare, ['init', '--bare', '--quiet', `--initial-branch=${mainBranch}`]);
      git(work, ['init', '--quiet', `--initial-branch=${mainBranch}`]);
      git(work, ['remote', 'add', 'origin', bare]);
      repos.set(fullName, { uuid: `{${randomUUID()}}`, fullName, mainBranch, bare, work });
      return fake.commit(fullName, files, { message: 'First commit' });
    },
    uuid: (fullName) => repo(fullName).uuid,
    commit(fullName, files, opts = {}) {
      const r = repo(fullName);
      const branch = opts.branch ?? r.mainBranch;
      if (tryGit(r.work, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== undefined) {
        // The connector moves branches through the REST calls, so start from what the bare repository has.
        git(r.work, ['fetch', '--quiet', '--prune', 'origin']);
        const remote = branchExists(r.bare, branch) ? `origin/${branch}` : `origin/${r.mainBranch}`;
        git(r.work, ['checkout', '--quiet', '-B', branch, remote]);
      }
      write(r.work, files);
      git(r.work, ['add', '-A']);
      git(r.work, ['commit', '--quiet', '--allow-empty', '-m', opts.message ?? 'Change flows']);
      git(r.work, ['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
      return git(r.work, ['rev-parse', 'HEAD']);
    },
    fileAt(fullName, branch, path) {
      const r = repo(fullName);
      if (objectType(r.bare, `refs/heads/${branch}`, path) !== 'blob') return undefined;
      return execFileSync('git', ['cat-file', 'blob', `refs/heads/${branch}:${path}`], { cwd: r.bare, env: GIT_ENV, encoding: 'utf8', windowsHide: true });
    },
    log: (fullName, branch) => git(repo(fullName).bare, ['log', '--format=%s', `refs/heads/${branch}`]).split('\n'),
    head: (fullName, branch) => git(repo(fullName).bare, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]),
    pullRequests: (fullName) => [...(prs.get(fullName) ?? [])],
    labels: (fullName, id) => labelsIn(pullRequest(fullName, id).description),
    openPullRequest(fullName, pr) {
      const r = repo(fullName);
      const list = prs.get(fullName) ?? [];
      const p: FakePullRequest = { id: list.length + 1, title: pr.title ?? `Change ${pr.source}`, description: '', source: pr.source, target: pr.target ?? r.mainBranch, state: 'OPEN', author: pr.author ?? 'bitbucket-tester' };
      prs.set(fullName, [...list, p]);
      return p;
    },
    closePullRequest(fullName, id, opts = {}) {
      pullRequest(fullName, id).state = opts.merged ? 'MERGED' : 'DECLINED';
    },
    statuses: (fullName, sha) => [...(statuses.get(`${fullName}@${sha}`) ?? [])],
    pullRequestEvent(fullName, id, event = 'pullrequest:created', opts = {}) {
      const r = repo(fullName);
      const p = pullRequest(fullName, id);
      const head = fake.head(fullName, p.source);
      return {
        actor: account(p.author),
        repository: { full_name: fullName, uuid: r.uuid, type: 'repository' },
        pullrequest: {
          id,
          title: p.title,
          state: p.state,
          author: account(p.author),
          links: { html: { href: html(r, id) } },
          source: { branch: { name: p.source }, commit: { hash: opts.shortHash ? head.slice(0, 12) : head }, repository: { full_name: opts.fork ?? fullName } },
          destination: { branch: { name: p.target }, repository: { full_name: fullName } },
        },
      };
    },
    pushEvent(fullName, branch, opts = {}) {
      const r = repo(fullName);
      const after = opts.deleted ? null : { type: 'branch', name: branch, target: { hash: fake.head(fullName, branch) } };
      return {
        actor: account('bitbucket-tester'),
        repository: { full_name: fullName, uuid: r.uuid, type: 'repository' },
        push: { changes: [{ new: after, old: { type: 'branch', name: branch }, created: false, closed: opts.deleted === true }] },
      };
    },
    async close() {
      const closed = new Promise<void>((r) => server.close(() => r()));
      // Node's fetch keeps connections open for reuse; drop them so closing does not wait on them.
      server.closeAllConnections();
      await closed;
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
  return fake;
}
