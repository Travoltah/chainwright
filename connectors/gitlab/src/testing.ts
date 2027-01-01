/**
 * A stand-in for GitLab in tests (no network, no real GitLab): the REST calls the connector makes, under `/api/v4`,
 * answered from local bare repositories that tests commit to, with one access token. It also builds the bodies of
 * the webhooks GitLab would send. Projects may sit in nested groups (`acme/qa/payments-tests`). Exported as
 * `@chainwright/gitlab/testing`; not used by the services.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A merge request the stand-in holds. */
export interface FakeMergeRequest {
  iid: number;
  title: string;
  description: string;
  source: string;
  target: string;
  state: 'opened' | 'closed' | 'merged';
  labels: string[];
  author: string;
}

/** A commit (pipeline) status the stand-in was sent, in GitLab's words. */
export interface FakeGitLabStatus {
  status: string;
  name: string;
  description: string;
  target_url?: string;
}

export interface FakeGitLab {
  /** REST base, http://127.0.0.1:<port>/api/v4. */
  apiUrl: string;
  /** file:// base the projects are cloned from. */
  gitUrl: string;
  /** The access token the stand-in takes. */
  token: string;
  /** Every request, as "METHOD /path" (the path as sent, still encoded). */
  calls: string[];
  /** Adds a project with these files on its default branch; returns the commit. Its id is the next number from 100. */
  addProject(fullPath: string, files: Record<string, string>, options?: { defaultBranch?: string }): string;
  /** The project's numeric id. */
  projectId(fullPath: string): string;
  /** Commits files (null deletes one) to a branch, creating it from the default branch if needed; returns the commit. */
  commit(fullPath: string, files: Record<string, string | null>, options?: { branch?: string; message?: string }): string;
  fileAt(fullPath: string, branch: string, path: string): string | undefined;
  /** The commit messages on a branch, newest first. */
  log(fullPath: string, branch: string): string[];
  head(fullPath: string, branch: string): string;
  mergeRequests(fullPath: string): FakeMergeRequest[];
  /** Opens a merge request from an existing branch, as someone working on GitLab would. */
  openMergeRequest(fullPath: string, mr: { source: string; target?: string; title?: string; author?: string }): FakeMergeRequest;
  closeMergeRequest(fullPath: string, iid: number, options?: { merged?: boolean }): void;
  statuses(fullPath: string, sha: string): FakeGitLabStatus[];
  /**
   * The body of GitLab's `Merge Request Hook` now. `action` is GitLab's (`open`, `reopen`, `update`, `close`, ...);
   * `newCommits` sets `oldrev` on an update, as GitLab does when commits were pushed; `fork` makes the source that project.
   */
  mergeRequestEvent(fullPath: string, iid: number, action?: string, options?: { newCommits?: boolean; fork?: string }): Record<string, unknown>;
  /** The body of GitLab's `Push Hook` for the branch as it is now. */
  pushEvent(fullPath: string, branch: string): Record<string, unknown>;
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

interface Project {
  id: string;
  fullPath: string;
  defaultBranch: string;
  bare: string;
  work: string;
}

/** Starts the stand-in on a free local port. */
export async function startFakeGitLab(options: { token?: string } = {}): Promise<FakeGitLab> {
  const token = options.token ?? `glpat-test-${Math.random().toString(36).slice(2)}`;
  const root = mkdtempSync(join(tmpdir(), 'cw-fake-gitlab-'));
  const projects = new Map<string, Project>();
  const byId = new Map<string, Project>();
  const calls: string[] = [];
  const mrs = new Map<string, FakeMergeRequest[]>();
  const statuses = new Map<string, FakeGitLabStatus[]>();

  const branchExists = (bare: string, branch: string): boolean => tryGit(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== undefined;
  const resolve = (bare: string, ref: string): string => (branchExists(bare, ref) ? `refs/heads/${ref}` : ref);
  const isFile = (bare: string, ref: string, path: string): boolean => tryGit(bare, ['cat-file', '-t', `${ref}:${path}`]) === 'blob';
  /** The last commit that changed `path` at `ref`. */
  const lastCommit = (bare: string, ref: string, path: string): string | undefined => tryGit(bare, ['log', '-1', '--format=%H', ref, '--', path]) || undefined;
  const mrJson = (p: Project, m: FakeMergeRequest) => ({
    iid: m.iid,
    web_url: `https://gitlab.example/${p.fullPath}/-/merge_requests/${m.iid}`,
    state: m.state,
    title: m.title,
    source_branch: m.source,
    target_branch: m.target,
    labels: m.labels,
  });

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => handle(req, res, raw));
  });
  const handle = (req: IncomingMessage, res: ServerResponse, raw: string) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['private-token'] !== token) return json(401, { message: '401 Unauthorized' });
    const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    // Each segment decoded on its own, so an encoded project path, branch or file path stays one segment.
    const path = url.pathname.split('/').map(decodeURIComponent);
    if (path[1] !== 'api' || path[2] !== 'v4') return json(404, { message: '404 Not Found' });
    const [, , , what, key, ...rest] = path;

    if (req.method === 'GET' && what === 'user' && key === undefined) return json(200, { username: 'chainwright-bot', name: 'Chainwright (test)' });
    if (what !== 'projects' || key === undefined) return json(404, { message: '404 Not Found' });
    const p = byId.get(key) ?? projects.get(key);
    if (!p) return json(404, { message: '404 Project Not Found' });
    if (rest.length === 0 && req.method === 'GET') {
      return json(200, { id: Number(p.id), path_with_namespace: p.fullPath, default_branch: p.defaultBranch, visibility: 'private' });
    }
    const [section, sub, ...more] = rest;

    if (section === 'repository' && sub === 'branches') {
      if (req.method === 'GET' && more[0]) {
        const sha = tryGit(p.bare, ['rev-parse', '--verify', `refs/heads/${more[0]}^{commit}`]);
        return sha ? json(200, { name: more[0], commit: { id: sha } }) : json(404, { message: '404 Branch Not Found' });
      }
      if (req.method === 'POST') {
        const branch = String(input['branch'] ?? '');
        const ref = String(input['ref'] ?? '');
        if (!branch || branchExists(p.bare, branch)) return json(400, { message: 'Branch already exists' });
        const sha = tryGit(p.bare, ['rev-parse', '--verify', `${resolve(p.bare, ref)}^{commit}`]);
        if (!sha) return json(400, { message: 'Invalid reference name' });
        git(p.bare, ['update-ref', `refs/heads/${branch}`, sha]);
        return json(201, { name: branch, commit: { id: sha } });
      }
    }
    if (section === 'repository' && sub === 'files' && more[0] && req.method === 'GET') {
      const ref = resolve(p.bare, url.searchParams.get('ref') ?? p.defaultBranch);
      if (!isFile(p.bare, ref, more[0])) return json(404, { message: '404 File Not Found' });
      const content = execFileSync('git', ['cat-file', 'blob', `${ref}:${more[0]}`], { cwd: p.bare, env: GIT_ENV, windowsHide: true });
      return json(200, { file_path: more[0], encoding: 'base64', content: content.toString('base64'), last_commit_id: lastCommit(p.bare, ref, more[0]) });
    }
    if (section === 'repository' && sub === 'commits' && req.method === 'POST') {
      const branch = String(input['branch'] ?? '');
      if (!branchExists(p.bare, branch)) return json(400, { message: 'You can only create or edit files when you are on a branch' });
      const files: Record<string, string> = {};
      for (const a of (input['actions'] as Record<string, unknown>[] | undefined) ?? []) {
        const file = String(a['file_path'] ?? '');
        const exists = isFile(p.bare, `refs/heads/${branch}`, file);
        if (a['action'] === 'create' && exists) return json(400, { message: 'A file with this name already exists' });
        if (a['action'] === 'update') {
          if (!exists) return json(400, { message: 'A file with this name doesn\'t exist' });
          if (a['last_commit_id'] !== undefined && a['last_commit_id'] !== lastCommit(p.bare, `refs/heads/${branch}`, file)) {
            return json(400, { message: 'You are attempting to update a file that has changed since you started editing it.' });
          }
        }
        const content = String(a['content'] ?? '');
        files[file] = a['encoding'] === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content;
      }
      const id = fake.commit(p.fullPath, files, { branch, message: String(input['commit_message'] ?? 'Update') });
      return json(201, { id, short_id: id.slice(0, 8), title: String(input['commit_message'] ?? '') });
    }
    if (section === 'merge_requests') {
      const list = mrs.get(p.fullPath) ?? [];
      if (sub === undefined && req.method === 'POST') {
        const source = String(input['source_branch'] ?? '');
        const target = String(input['target_branch'] ?? '');
        if (!branchExists(p.bare, source) || !branchExists(p.bare, target)) return json(400, { message: 'Invalid source or target branch' });
        if (list.some((m) => m.state === 'opened' && m.source === source)) return json(409, { message: ['Another open merge request already exists for this source branch'] });
        const m: FakeMergeRequest = { iid: list.length + 1, title: String(input['title'] ?? ''), description: String(input['description'] ?? ''), source, target, state: 'opened', labels: [], author: 'chainwright-bot' };
        mrs.set(p.fullPath, [...list, m]);
        return json(201, mrJson(p, m));
      }
      const m = list.find((x) => x.iid === Number(sub));
      if (!m) return json(404, { message: '404 Not found' });
      if (req.method === 'GET') return json(200, mrJson(p, m));
      if (req.method === 'PUT') {
        for (const l of String(input['add_labels'] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) if (!m.labels.includes(l)) m.labels.push(l);
        return json(200, mrJson(p, m));
      }
    }
    if (section === 'statuses' && sub && req.method === 'POST') {
      if (tryGit(p.bare, ['cat-file', '-t', sub]) !== 'commit') return json(404, { message: '404 References for commit Not Found' });
      const state = String(input['state'] ?? '');
      if (!['pending', 'running', 'success', 'failed', 'canceled', 'skipped'].includes(state)) return json(400, { message: 'state does not have a valid value' });
      const name = String(input['name'] ?? 'default');
      const key2 = `${p.fullPath}@${sub}`;
      const set = statuses.get(key2) ?? [];
      const last = [...set].reverse().find((s) => s.name === name);
      if (last?.status === state) return json(400, { message: `Cannot transition status via :${state} from :${state}` });
      const status: FakeGitLabStatus = { status: state, name, description: String(input['description'] ?? '') };
      if (typeof input['target_url'] === 'string') status.target_url = input['target_url'];
      statuses.set(key2, [...set, status]);
      return json(201, { id: set.length + 1, sha: sub, ...status });
    }
    json(404, { message: '404 Not Found' });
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
  const project = (fullPath: string): Project => {
    const p = projects.get(fullPath);
    if (!p) throw new Error(`No fake GitLab project ${fullPath}`);
    return p;
  };

  const fake: FakeGitLab = {
    apiUrl: `http://127.0.0.1:${port}/api/v4`,
    gitUrl: pathToFileURL(join(root, 'git')).href,
    token,
    calls,
    addProject(fullPath, files, opts = {}) {
      const defaultBranch = opts.defaultBranch ?? 'main';
      const bare = join(root, 'git', `${fullPath}.git`);
      const work = join(root, 'work', fullPath);
      mkdirSync(bare, { recursive: true });
      mkdirSync(work, { recursive: true });
      git(bare, ['init', '--bare', '--quiet', `--initial-branch=${defaultBranch}`]);
      git(work, ['init', '--quiet', `--initial-branch=${defaultBranch}`]);
      git(work, ['remote', 'add', 'origin', bare]);
      const p: Project = { id: String(100 + projects.size), fullPath, defaultBranch, bare, work };
      projects.set(fullPath, p);
      byId.set(p.id, p);
      return fake.commit(fullPath, files, { message: 'First commit' });
    },
    projectId: (fullPath) => project(fullPath).id,
    commit(fullPath, files, opts = {}) {
      const p = project(fullPath);
      const branch = opts.branch ?? p.defaultBranch;
      if (tryGit(p.work, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== undefined) {
        // The connector moves branches through the REST calls, so start from what the bare repository has.
        git(p.work, ['fetch', '--quiet', '--prune', 'origin']);
        const remote = branchExists(p.bare, branch) ? `origin/${branch}` : `origin/${p.defaultBranch}`;
        git(p.work, ['checkout', '--quiet', '-B', branch, remote]);
      }
      write(p.work, files);
      git(p.work, ['add', '-A']);
      git(p.work, ['commit', '--quiet', '--allow-empty', '-m', opts.message ?? 'Change flows']);
      git(p.work, ['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
      return git(p.work, ['rev-parse', 'HEAD']);
    },
    fileAt(fullPath, branch, path) {
      const p = project(fullPath);
      if (!isFile(p.bare, `refs/heads/${branch}`, path)) return undefined;
      return execFileSync('git', ['cat-file', 'blob', `refs/heads/${branch}:${path}`], { cwd: p.bare, env: GIT_ENV, encoding: 'utf8', windowsHide: true });
    },
    log: (fullPath, branch) => git(project(fullPath).bare, ['log', '--format=%s', `refs/heads/${branch}`]).split('\n'),
    head: (fullPath, branch) => git(project(fullPath).bare, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]),
    mergeRequests: (fullPath) => [...(mrs.get(fullPath) ?? [])],
    openMergeRequest(fullPath, mr) {
      const p = project(fullPath);
      const list = mrs.get(fullPath) ?? [];
      const m: FakeMergeRequest = { iid: list.length + 1, title: mr.title ?? `Change ${mr.source}`, description: '', source: mr.source, target: mr.target ?? p.defaultBranch, state: 'opened', labels: [], author: mr.author ?? 'gitlab-tester' };
      mrs.set(fullPath, [...list, m]);
      return m;
    },
    closeMergeRequest(fullPath, iid, opts = {}) {
      const m = (mrs.get(fullPath) ?? []).find((x) => x.iid === iid);
      if (!m) throw new Error(`No merge request !${iid} in ${fullPath}`);
      m.state = opts.merged ? 'merged' : 'closed';
    },
    statuses: (fullPath, sha) => [...(statuses.get(`${fullPath}@${sha}`) ?? [])],
    mergeRequestEvent(fullPath, iid, action = 'open', opts = {}) {
      const p = project(fullPath);
      const m = (mrs.get(fullPath) ?? []).find((x) => x.iid === iid);
      if (!m) throw new Error(`No merge request !${iid} in ${fullPath}`);
      const head = fake.head(fullPath, m.source);
      return {
        object_kind: 'merge_request',
        event_type: 'merge_request',
        user: { username: m.author, name: m.author },
        project: { id: Number(p.id), path_with_namespace: fullPath, default_branch: p.defaultBranch },
        object_attributes: {
          iid,
          title: m.title,
          url: `https://gitlab.example/${fullPath}/-/merge_requests/${iid}`,
          state: m.state,
          action,
          source_branch: m.source,
          target_branch: m.target,
          last_commit: { id: head },
          ...(opts.newCommits ? { oldrev: '1'.repeat(40) } : {}),
          source: { path_with_namespace: opts.fork ?? fullPath },
          target: { path_with_namespace: fullPath },
        },
      };
    },
    pushEvent(fullPath, branch) {
      const p = project(fullPath);
      return {
        object_kind: 'push',
        ref: `refs/heads/${branch}`,
        before: '0'.repeat(40),
        after: fake.head(fullPath, branch),
        project: { id: Number(p.id), path_with_namespace: fullPath, default_branch: p.defaultBranch },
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
