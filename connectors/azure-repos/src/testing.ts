/**
 * A stand-in for Azure DevOps in tests (no network, no real Azure DevOps): the REST calls the connector makes, for
 * one organization, answered from local bare repositories that tests commit to, with one personal access token. It
 * also builds the bodies of the service hooks Azure DevOps would send. Exported as `@chainwright/azure-repos/testing`;
 * not used by the services.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A pull request the stand-in holds. */
export interface FakePullRequest {
  id: number;
  title: string;
  description: string;
  source: string;
  target: string;
  status: 'active' | 'completed' | 'abandoned';
  author: string;
  labels: string[];
}

/** A status the stand-in was sent, in Azure DevOps' words, its context as `genre/name`. Each one is kept, oldest first. */
export interface FakeAzureStatus {
  state: string;
  context: string;
  description: string;
  targetUrl?: string;
}

export interface FakeAzureDevOps {
  /** The organization's address, http://127.0.0.1:<port>/acme: REST calls and web pages. */
  url: string;
  /** file:// base the repositories are cloned from, as `<gitUrl>/<project>/_git/<name>`. */
  gitUrl: string;
  /** The personal access token the stand-in takes. */
  token: string;
  /** Every request, as "METHOD /path" (the path as sent, still encoded). */
  calls: string[];
  /** Adds `project/name` with these files on its default branch; returns the commit. */
  addRepository(fullName: string, files: Record<string, string>, options?: { defaultBranch?: string }): string;
  /** The repository's id (a GUID). */
  id(fullName: string): string;
  /** Commits files (null deletes one) to a branch, creating it from the default branch if needed; returns the commit. */
  commit(fullName: string, files: Record<string, string | null>, options?: { branch?: string; message?: string }): string;
  fileAt(fullName: string, branch: string, path: string): string | undefined;
  /** The commit messages on a branch, newest first. */
  log(fullName: string, branch: string): string[];
  head(fullName: string, branch: string): string;
  pullRequests(fullName: string): FakePullRequest[];
  labels(fullName: string, id: number): string[];
  /** Opens a pull request from an existing branch, as someone working in Azure DevOps would. */
  openPullRequest(fullName: string, pr: { source: string; target?: string; title?: string; author?: string }): FakePullRequest;
  closePullRequest(fullName: string, id: number, options?: { merged?: boolean }): void;
  /** The statuses set on a commit. */
  statuses(fullName: string, sha: string): FakeAzureStatus[];
  /** The statuses set on a pull request. */
  pullRequestStatuses(fullName: string, id: number): FakeAzureStatus[];
  /**
   * The body of a `git.pullrequest.*` service hook now; `eventType` defaults to `git.pullrequest.created`. `fork`
   * makes the source that repository (`project/name`), or a deleted fork when null.
   */
  pullRequestEvent(fullName: string, id: number, eventType?: string, options?: { fork?: string | null }): Record<string, unknown>;
  /** The body of a `git.push` service hook for the branch as it is now; `deleted` says the branch was deleted. */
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

const ZERO = '0'.repeat(40);
const STATES = ['pending', 'succeeded', 'failed', 'error', 'notApplicable', 'notSet'];

interface Repo {
  id: string;
  project: string;
  name: string;
  defaultBranch: string;
  bare: string;
  work: string;
}

/** Starts the stand-in on a free local port, for the organization `acme`. */
export async function startFakeAzureDevOps(options: { token?: string } = {}): Promise<FakeAzureDevOps> {
  const token = options.token ?? `azdo-test-${Math.random().toString(36).slice(2)}`;
  const root = mkdtempSync(join(tmpdir(), 'cw-fake-azure-'));
  const repos = new Map<string, Repo>();
  const calls: string[] = [];
  const prs = new Map<string, FakePullRequest[]>();
  const statuses = new Map<string, FakeAzureStatus[]>();
  let orgUrl = '';

  const full = (r: Repo) => `${r.project}/${r.name}`;
  const branchExists = (bare: string, branch: string): boolean => tryGit(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== undefined;
  const isCommit = (bare: string, sha: string): boolean => /^[0-9a-f]{40}$/.test(sha) && tryGit(bare, ['cat-file', '-t', sha]) === 'commit';
  const webUrl = (r: Repo) => `${orgUrl}/${encodeURIComponent(r.project)}/_git/${encodeURIComponent(r.name)}`;
  const repoJson = (r: Repo) => ({ id: r.id, name: r.name, project: { name: r.project, visibility: 'private' }, remoteUrl: webUrl(r).replace('http://', 'http://acme@') });
  const identity = (name: string) => ({ displayName: name, uniqueName: `${name}@example.invalid` });
  const prJson = (r: Repo, p: FakePullRequest) => ({
    pullRequestId: p.id,
    title: p.title,
    description: p.description,
    status: p.status,
    sourceRefName: `refs/heads/${p.source}`,
    targetRefName: `refs/heads/${p.target}`,
    repository: repoJson(r),
    createdBy: identity(p.author),
    lastMergeSourceCommit: { commitId: fake.head(full(r), p.source) },
    url: `${orgUrl}/_apis/git/repositories/${r.id}/pullRequests/${p.id}`,
  });
  const contextOf = (c: unknown): string | undefined => {
    const ctx = c as { genre?: unknown; name?: unknown } | undefined;
    if (typeof ctx?.name !== 'string' || !ctx.name) return undefined;
    return typeof ctx.genre === 'string' && ctx.genre ? `${ctx.genre}/${ctx.name}` : ctx.name;
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks)).catch((err: unknown) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: err instanceof Error ? err.message : String(err) }));
      });
    });
  });
  const handle = async (req: IncomingMessage, res: ServerResponse, raw: Buffer): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const error = (status: number, message: string) => json(status, { message, typeKey: 'GitException' });
    const input = <T>(): T => JSON.parse(raw.toString('utf8') || '{}') as T;
    // A personal access token is the password of basic authentication, with any user name.
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const password = basic ? Buffer.from(basic, 'base64').toString('utf8').split(':').slice(1).join(':') : undefined;
    if (password !== token) return error(401, 'TF400813: The user is not authorized to access this resource.');
    if (!url.searchParams.get('api-version')) return error(400, 'TF400813: No api-version was supplied for the request.');
    // Each segment decoded on its own, so an encoded name stays one segment.
    const path = url.pathname.split('/').map(decodeURIComponent);
    if (path[1] !== 'acme') return error(404, 'TF200016: The organization does not exist.');
    if (req.method === 'GET' && path[2] === '_apis' && path[3] === 'connectionData' && path.length === 4) {
      return json(200, { authenticatedUser: { providerDisplayName: 'Chainwright (test)' } });
    }
    // /acme[/project]/_apis/git/repositories/<name or id>/...
    const apis = path.indexOf('_apis');
    const project = apis === 3 ? path[2] : undefined;
    if (apis < 0 || path[apis + 1] !== 'git' || path[apis + 2] !== 'repositories') return error(404, 'The resource cannot be found.');
    const key = path[apis + 3] ?? '';
    const [section, ...rest] = path.slice(apis + 4);
    const r = [...repos.values()].find((x) => x.id === key || (project !== undefined && x.project.toLowerCase() === project.toLowerCase() && x.name.toLowerCase() === key.toLowerCase()));
    if (!r) return error(404, `TF401019: The Git repository with name or identifier ${key} does not exist or you do not have permissions for the operation you are attempting.`);
    const name = full(r);
    if (section === undefined && req.method === 'GET') return json(200, { ...repoJson(r), defaultBranch: `refs/heads/${r.defaultBranch}` });

    if (section === 'refs' && rest.length === 0 && req.method === 'GET') {
      const prefix = `refs/${url.searchParams.get('filter') ?? ''}`;
      const lines = git(r.bare, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']).split('\n').filter(Boolean);
      const value = lines.map((l) => l.split(' ')).filter(([ref]) => ref?.startsWith(prefix)).map(([ref, objectId]) => ({ name: ref, objectId }));
      return json(200, { value, count: value.length });
    }
    if (section === 'refs' && rest.length === 0 && req.method === 'POST') {
      const updates = input<{ name?: string; oldObjectId?: string; newObjectId?: string }[]>();
      const value = updates.map((u) => {
        const branch = u.name?.replace(/^refs\/heads\//, '') ?? '';
        const ok = u.oldObjectId === ZERO && !!branch && !branchExists(r.bare, branch) && !!u.newObjectId && isCommit(r.bare, u.newObjectId);
        if (ok) git(r.bare, ['update-ref', `refs/heads/${branch}`, u.newObjectId ?? '']);
        return { name: u.name, newObjectId: u.newObjectId, success: ok, updateStatus: ok ? 'succeeded' : 'staleOldObjectId' };
      });
      return json(200, { value, count: value.length });
    }
    if (section === 'items' && rest.length === 0 && req.method === 'GET') {
      const filePath = (url.searchParams.get('path') ?? '').replace(/^\/+/, '');
      const version = url.searchParams.get('versionDescriptor.version') ?? r.defaultBranch;
      const type = url.searchParams.get('versionDescriptor.versionType') ?? 'branch';
      let commit: string | undefined;
      if (type === 'branch') {
        if (!branchExists(r.bare, version)) return error(400, `TF401175: The version descriptor <Branch: ${version} > could not be resolved to a version commit.`);
        commit = fake.head(name, version);
      } else if (isCommit(r.bare, version)) commit = version;
      if (!commit) return error(404, `TF401175: The version descriptor <Commit: ${version} > could not be resolved.`);
      const objectType = tryGit(r.bare, ['cat-file', '-t', `${commit}:${filePath}`]);
      if (!objectType) return error(404, `TF401174: The item '/${filePath}' could not be found in the repository.`);
      const objectId = git(r.bare, ['rev-parse', `${commit}:${filePath}`]);
      if (objectType !== 'blob') return json(200, { objectId, gitObjectType: 'tree', commitId: commit, path: `/${filePath}`, isFolder: true });
      const content = execFileSync('git', ['cat-file', 'blob', objectId], { cwd: r.bare, env: GIT_ENV, encoding: 'utf8', windowsHide: true });
      return json(200, { objectId, gitObjectType: 'blob', commitId: commit, path: `/${filePath}`, content });
    }
    if (section === 'pushes' && rest.length === 0 && req.method === 'POST') {
      const push = input<{
        refUpdates?: { name?: string; oldObjectId?: string }[];
        commits?: { comment?: string; changes?: { changeType?: string; item?: { path?: string }; newContent?: { content?: string } }[] }[];
      }>();
      const ref = push.refUpdates?.[0];
      const branch = ref?.name?.replace(/^refs\/heads\//, '') ?? '';
      const head = branchExists(r.bare, branch) ? fake.head(name, branch) : ZERO;
      if (ref?.oldObjectId !== head) return error(409, `TF401028: The reference 'refs/heads/${branch}' has already been updated by another client, so you cannot update it.`);
      const commit = push.commits?.[0];
      const files: Record<string, string | null> = {};
      for (const change of commit?.changes ?? []) {
        const file = (change.item?.path ?? '').replace(/^\/+/, '');
        const exists = head !== ZERO && tryGit(r.bare, ['cat-file', '-t', `${head}:${file}`]) === 'blob';
        if (change.changeType === 'add' && exists) return error(400, `TF402455: The path '/${file}' already exists.`);
        if (change.changeType === 'edit' && !exists) return error(400, `TF401174: The item '/${file}' could not be found.`);
        files[file] = change.changeType === 'delete' ? null : (change.newContent?.content ?? '');
      }
      const sha = fake.commit(name, files, { branch, message: commit?.comment ?? 'Update' });
      return json(201, { commits: [{ commitId: sha, comment: commit?.comment }], refUpdates: [{ name: ref?.name, oldObjectId: head, newObjectId: sha }] });
    }
    if (section?.toLowerCase() === 'pullrequests') {
      const list = prs.get(name) ?? [];
      if (rest.length === 0 && req.method === 'POST') {
        const body = input<{ title?: string; description?: string; sourceRefName?: string; targetRefName?: string }>();
        const source = body.sourceRefName?.replace(/^refs\/heads\//, '') ?? '';
        const target = body.targetRefName?.replace(/^refs\/heads\//, '') ?? '';
        if (!branchExists(r.bare, source) || !branchExists(r.bare, target)) return error(400, 'TF401398: The pull request cannot be activated because the source and/or the target branch no longer exists.');
        if ((body.description ?? '').length > 4000) return error(400, 'The description is longer than 4000 characters.');
        const p: FakePullRequest = { id: list.length + 1, title: body.title ?? '', description: body.description ?? '', source, target, status: 'active', author: 'Chainwright (test)', labels: [] };
        prs.set(name, [...list, p]);
        return json(201, prJson(r, p));
      }
      if (rest.length === 0 && req.method === 'GET') {
        const want = url.searchParams.get('searchCriteria.status') ?? 'active';
        const value = list.filter((p) => want === 'all' || p.status === want).map((p) => prJson(r, p));
        return json(200, { value, count: value.length });
      }
      const p = list.find((x) => x.id === Number(rest[0]));
      if (!p) return error(404, `TF401180: The requested pull request was not found.`);
      if (rest.length === 1 && req.method === 'GET') return json(200, prJson(r, p));
      if (rest[1] === 'labels' && rest.length === 2) {
        if (req.method === 'GET') return json(200, { value: p.labels.map((l) => ({ name: l, active: true })), count: p.labels.length });
        if (req.method === 'POST') {
          const label = input<{ name?: string }>().name ?? '';
          if (!label) return error(400, 'The label name is required.');
          if (!p.labels.some((l) => l.toLowerCase() === label.toLowerCase())) p.labels.push(label);
          return json(200, { name: label, active: true });
        }
      }
      if (rest[1] === 'statuses' && rest.length === 2 && req.method === 'POST') {
        const s = input<{ state?: string; description?: string; context?: unknown; targetUrl?: string }>();
        const context = contextOf(s.context);
        if (!context || !STATES.includes(s.state ?? '')) return error(400, 'The status needs a state and a context name.');
        const at = `${name}#${p.id}`;
        statuses.set(at, [...(statuses.get(at) ?? []), { state: s.state ?? '', context, description: s.description ?? '', ...(s.targetUrl ? { targetUrl: s.targetUrl } : {}) }]);
        return json(200, { id: (statuses.get(at) ?? []).length, state: s.state });
      }
    }
    if (section === 'commits' && rest[1] === 'statuses' && rest.length === 2 && req.method === 'POST') {
      const sha = rest[0] ?? '';
      if (!isCommit(r.bare, sha)) return error(404, `TF401029: The commit ${sha} could not be found.`);
      const s = input<{ state?: string; description?: string; context?: unknown; targetUrl?: string }>();
      const context = contextOf(s.context);
      if (!context || !STATES.includes(s.state ?? '')) return error(400, 'The status needs a state and a context name.');
      const at = `${name}@${sha}`;
      statuses.set(at, [...(statuses.get(at) ?? []), { state: s.state ?? '', context, description: s.description ?? '', ...(s.targetUrl ? { targetUrl: s.targetUrl } : {}) }]);
      return json(201, { id: (statuses.get(at) ?? []).length, state: s.state });
    }
    error(404, 'The resource cannot be found.');
  };
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  orgUrl = `http://127.0.0.1:${port}/acme`;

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
    if (!r) throw new Error(`No fake Azure DevOps repository ${fullName}`);
    return r;
  };
  const pullRequest = (fullName: string, id: number): FakePullRequest => {
    const p = (prs.get(fullName) ?? []).find((x) => x.id === id);
    if (!p) throw new Error(`No pull request ${id} in ${fullName}`);
    return p;
  };

  const fake: FakeAzureDevOps = {
    url: orgUrl,
    gitUrl: pathToFileURL(join(root, 'git')).href,
    token,
    calls,
    addRepository(fullName, files, opts = {}) {
      const [project, name, ...more] = fullName.split('/');
      if (!project || !name || more.length > 0) throw new Error(`An Azure Repos repository is project/name, not ${fullName}`);
      const defaultBranch = opts.defaultBranch ?? 'main';
      const bare = join(root, 'git', project, '_git', name);
      const work = join(root, 'work', project, name);
      mkdirSync(bare, { recursive: true });
      mkdirSync(work, { recursive: true });
      git(bare, ['init', '--bare', '--quiet', `--initial-branch=${defaultBranch}`]);
      git(work, ['init', '--quiet', `--initial-branch=${defaultBranch}`]);
      git(work, ['remote', 'add', 'origin', bare]);
      repos.set(fullName, { id: randomUUID(), project, name, defaultBranch, bare, work });
      return fake.commit(fullName, files, { message: 'First commit' });
    },
    id: (fullName) => repo(fullName).id,
    commit(fullName, files, opts = {}) {
      const r = repo(fullName);
      const branch = opts.branch ?? r.defaultBranch;
      if (tryGit(r.work, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== undefined) {
        // The connector moves branches through the REST calls, so start from what the bare repository has.
        git(r.work, ['fetch', '--quiet', '--prune', 'origin']);
        const remote = branchExists(r.bare, branch) ? `origin/${branch}` : `origin/${r.defaultBranch}`;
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
      if (tryGit(r.bare, ['cat-file', '-t', `refs/heads/${branch}:${path}`]) !== 'blob') return undefined;
      return execFileSync('git', ['cat-file', 'blob', `refs/heads/${branch}:${path}`], { cwd: r.bare, env: GIT_ENV, encoding: 'utf8', windowsHide: true });
    },
    log: (fullName, branch) => git(repo(fullName).bare, ['log', '--format=%s', `refs/heads/${branch}`]).split('\n'),
    head: (fullName, branch) => git(repo(fullName).bare, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]),
    pullRequests: (fullName) => [...(prs.get(fullName) ?? [])],
    labels: (fullName, id) => [...pullRequest(fullName, id).labels],
    openPullRequest(fullName, pr) {
      const r = repo(fullName);
      const list = prs.get(fullName) ?? [];
      const p: FakePullRequest = { id: list.length + 1, title: pr.title ?? `Change ${pr.source}`, description: '', source: pr.source, target: pr.target ?? r.defaultBranch, status: 'active', author: pr.author ?? 'Azure Tester', labels: [] };
      prs.set(fullName, [...list, p]);
      return p;
    },
    closePullRequest(fullName, id, opts = {}) {
      pullRequest(fullName, id).status = opts.merged ? 'completed' : 'abandoned';
    },
    statuses: (fullName, sha) => [...(statuses.get(`${fullName}@${sha}`) ?? [])],
    pullRequestStatuses: (fullName, id) => [...(statuses.get(`${fullName}#${id}`) ?? [])],
    pullRequestEvent(fullName, id, eventType = 'git.pullrequest.created', opts = {}) {
      const r = repo(fullName);
      const p = pullRequest(fullName, id);
      const [forkProject, forkName] = (opts.fork ?? '').split('/');
      const fork = opts.fork === undefined ? {} : { forkSource: { name: `refs/heads/${p.source}`, repository: opts.fork === null ? null : { name: forkName, project: { name: forkProject } } } };
      return {
        id: randomUUID(),
        eventType,
        publisherId: 'tfs',
        message: { text: `${p.author} ${eventType.split('.').pop()} pull request ${id} (${p.title}) in ${r.name}` },
        resource: { ...prJson(r, p), ...fork },
        resourceVersion: '1.0',
        createdDate: new Date().toISOString(),
      };
    },
    pushEvent(fullName, branch, opts = {}) {
      const r = repo(fullName);
      const after = opts.deleted ? ZERO : fake.head(fullName, branch);
      return {
        id: randomUUID(),
        eventType: 'git.push',
        publisherId: 'tfs',
        resource: { refUpdates: [{ name: `refs/heads/${branch}`, oldObjectId: ZERO, newObjectId: after }], repository: repoJson(r), pushedBy: identity('Azure Tester') },
        resourceVersion: '1.0',
        createdDate: new Date().toISOString(),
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
