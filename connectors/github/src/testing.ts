/**
 * A stand-in for GitHub in tests (no network, no real app): the REST calls the connector makes, answered from local
 * bare repositories that tests commit to, and a real RSA key pair so the app's JWT is checked properly. It also
 * builds the bodies of the webhooks GitHub would send (tests sign them with signWebhook from the connector SDK).
 * Exported as `@chainwright/github/testing`; not used by the services.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface FakeRepo {
  installationId: string;
  defaultBranch?: string;
}

/** A pull request the stand-in holds. */
export interface FakePull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: 'open' | 'closed';
  merged: boolean;
  labels: string[];
}

/** A commit status the stand-in was sent. */
export interface FakeStatus {
  state: string;
  context: string;
  description: string;
  target_url?: string;
}

export interface FakeGitHub {
  apiUrl: string;
  /** file:// base the repositories are cloned from. */
  gitUrl: string;
  appId: string;
  privateKey: string;
  /** Installation tokens handed out, by installation id. */
  tokens: Map<string, string[]>;
  /** Every request, as "METHOD /path". */
  calls: string[];
  /** Adds a repository with these files on its default branch; returns the commit. */
  addRepo(fullName: string, repo: FakeRepo, files: Record<string, string>): string;
  /** Commits a symbolic link (Git mode 120000) to the default branch, as a hostile repository could; returns the commit. */
  commitSymlink(fullName: string, path: string, target: string): string;
  /** Commits files (null deletes one) to a branch, creating the branch from the default one if needed; returns the commit. */
  commit(fullName: string, files: Record<string, string | null>, options?: { branch?: string; message?: string }): string;
  /** A file's text on a branch, or undefined. */
  fileAt(fullName: string, branch: string, path: string): string | undefined;
  /** The commit messages on a branch, newest first. */
  log(fullName: string, branch: string): string[];
  /** The repository's pull requests, in the order they were opened. */
  pulls(fullName: string): FakePull[];
  /** Closes a pull request, as merged or not (merging does not change the base branch). */
  closePull(fullName: string, number: number, options?: { merged?: boolean }): void;
  /** Opens a pull request from an existing branch, as someone working on GitHub would. */
  openPull(fullName: string, pull: { head: string; base?: string; title?: string; author?: string }): FakePull;
  /** The commit statuses set on a commit, oldest first. */
  statuses(fullName: string, sha: string): FakeStatus[];
  /** The body GitHub's `pull_request` webhook would send now; `fork` makes the head come from that repository. */
  pullRequestEvent(fullName: string, number: number, action?: string, options?: { fork?: string; installationId?: string }): Record<string, unknown>;
  /** The body GitHub's `push` webhook would send for the branch as it is now. */
  pushEvent(fullName: string, branch: string): Record<string, unknown>;
  /** The commit a branch points at. */
  head(fullName: string, branch: string): string;
  close(): Promise<void>;
}

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid', GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
}

/** Starts the stand-in on a free local port. */
export async function startFakeGitHub(options: { appId?: string } = {}): Promise<FakeGitHub> {
  const appId = options.appId ?? '424242';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const root = mkdtempSync(join(tmpdir(), 'cw-fake-github-'));
  const repos = new Map<string, Required<FakeRepo> & { bare: string; work: string }>();
  const tokens = new Map<string, string[]>();
  const live = new Map<string, string>();
  const calls: string[] = [];
  const pulls = new Map<string, FakePull[]>();
  const statuses = new Map<string, FakeStatus[]>();
  const authors = new Map<string, string>();

  const jwtOk = (auth: string | undefined): boolean => {
    const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth ?? '');
    if (!m) return false;
    const [, head, body, sig] = m as unknown as [string, string, string, string];
    if (!verify('sha256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(sig, 'base64url'))) return false;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { iss?: string; exp?: number; iat?: number };
    const now = Date.now() / 1000;
    return claims.iss === appId && (claims.exp ?? 0) > now && (claims.iat ?? Infinity) <= now;
  };
  const tokenOk = (auth: string | undefined, installationId: string): boolean => {
    const t = /^token (\S+)$/.exec(auth ?? '')?.[1];
    return t !== undefined && live.get(t) === installationId;
  };

  /** The blob id of `path` at `ref` in a bare repository, or undefined when it is not a file there. */
  const blobAt = (bare: string, ref: string, path: string): string | undefined => {
    try {
      if (git(bare, ['cat-file', '-t', `${ref}:${path}`]) !== 'blob') return undefined;
      return git(bare, ['rev-parse', `${ref}:${path}`]);
    } catch {
      return undefined;
    }
  };
  const branchExists = (bare: string, branch: string): boolean => {
    try {
      git(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  };
  const pullJson = (fullName: string, p: FakePull) => ({
    number: p.number,
    html_url: `https://github.example/${fullName}/pull/${p.number}`,
    state: p.state,
    merged: p.merged,
    title: p.title,
    head: { ref: p.head },
    base: { ref: p.base },
    labels: p.labels.map((name) => ({ name })),
  });

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => handle(req, res, raw));
  });
  const handle = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, raw: string) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const auth = req.headers.authorization;
    const path = url.pathname.split('/').map(decodeURIComponent);

    if (req.method === 'GET' && url.pathname === '/app') return jwtOk(auth) ? json(200, { name: 'Chainwright (test)', slug: 'chainwright-test' }) : json(401, { message: 'Bad credentials' });
    if (req.method === 'POST' && path[1] === 'app' && path[2] === 'installations' && path[4] === 'access_tokens') {
      if (!jwtOk(auth)) return json(401, { message: 'Bad credentials' });
      const id = path[3] ?? '';
      if (![...repos.values()].some((r) => r.installationId === id)) return json(404, { message: 'Not Found' });
      const token = `ghs_test_${tokens.size}_${Math.random().toString(36).slice(2)}`;
      tokens.set(id, [...(tokens.get(id) ?? []), token]);
      live.set(token, id);
      return json(201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (path[1] === 'repos' && req.method !== 'GET') {
      const fullName = `${path[2]}/${path[3]}`;
      const repo = repos.get(fullName);
      if (!repo || !tokenOk(auth, repo.installationId)) return json(404, { message: 'Not Found' });
      if (req.method === 'POST' && path[4] === 'git' && path[5] === 'refs') {
        const ref = String(input['ref'] ?? '');
        const sha = String(input['sha'] ?? '');
        if (!ref.startsWith('refs/heads/') || branchExists(repo.bare, ref.slice('refs/heads/'.length))) return json(422, { message: 'Reference already exists' });
        try {
          git(repo.bare, ['update-ref', ref, sha]);
        } catch {
          return json(422, { message: 'Object does not exist' });
        }
        return json(201, { ref, object: { sha } });
      }
      if (req.method === 'PUT' && path[4] === 'contents') {
        const file = path.slice(5).join('/');
        const branch = String(input['branch'] ?? repo.defaultBranch);
        if (!branchExists(repo.bare, branch)) return json(404, { message: 'Branch not found' });
        const current = blobAt(repo.bare, `refs/heads/${branch}`, file);
        const given = typeof input['sha'] === 'string' ? input['sha'] : undefined;
        if (given !== current) return json(current && !given ? 422 : 409, { message: `${file} does not match ${given ?? '(none)'}` });
        const content = Buffer.from(String(input['content'] ?? ''), 'base64').toString('utf8');
        const sha = fake.commit(fullName, { [file]: content }, { branch, message: String(input['message'] ?? 'Update') });
        return json(current ? 200 : 201, { content: { path: file, sha: blobAt(repo.bare, sha, file) }, commit: { sha } });
      }
      if (req.method === 'POST' && path[4] === 'pulls' && path.length === 5) {
        const list = pulls.get(fullName) ?? [];
        const head = String(input['head'] ?? '');
        const base = String(input['base'] ?? '');
        if (!branchExists(repo.bare, head) || !branchExists(repo.bare, base)) return json(422, { message: 'Validation Failed: head or base does not exist' });
        if (list.some((p) => p.state === 'open' && p.head === head)) return json(422, { message: `A pull request already exists for ${head}.` });
        const p: FakePull = { number: list.length + 1, title: String(input['title'] ?? ''), body: String(input['body'] ?? ''), head, base, state: 'open', merged: false, labels: [] };
        pulls.set(fullName, [...list, p]);
        return json(201, pullJson(fullName, p));
      }
      if (req.method === 'POST' && path[4] === 'statuses' && path[5]) {
        const sha = path[5];
        try {
          git(repo.bare, ['cat-file', '-e', `${sha}^{commit}`]);
        } catch {
          return json(422, { message: 'No commit found for SHA' });
        }
        if (!['pending', 'success', 'failure', 'error'].includes(String(input['state']))) return json(422, { message: 'Validation Failed: state' });
        const status: FakeStatus = { state: String(input['state']), context: String(input['context'] ?? 'default'), description: String(input['description'] ?? '') };
        if (typeof input['target_url'] === 'string') status.target_url = input['target_url'];
        const key = `${fullName}@${sha}`;
        statuses.set(key, [...(statuses.get(key) ?? []), status]);
        return json(201, { id: statuses.get(key)?.length, ...status });
      }
      if (req.method === 'POST' && path[4] === 'issues' && path[6] === 'labels') {
        const p = (pulls.get(fullName) ?? []).find((x) => x.number === Number(path[5]));
        if (!p) return json(404, { message: 'Not Found' });
        for (const l of (input['labels'] as string[] | undefined) ?? []) if (!p.labels.includes(l)) p.labels.push(l);
        return json(200, p.labels.map((name) => ({ name })));
      }
      return json(404, { message: 'Not Found' });
    }
    if (path[1] === 'repos' && req.method === 'GET') {
      const repo = repos.get(`${path[2]}/${path[3]}`);
      if (path[4] === 'installation') {
        if (!jwtOk(auth)) return json(401, { message: 'Bad credentials' });
        return repo ? json(200, { id: Number(repo.installationId) }) : json(404, { message: 'Not Found' });
      }
      if (!repo || !tokenOk(auth, repo.installationId)) return json(404, { message: 'Not Found' });
      if (path.length === 4) return json(200, { full_name: `${path[2]}/${path[3]}`, default_branch: repo.defaultBranch, private: true });
      if (path[4] === 'contents') {
        const file = path.slice(5).join('/');
        const ref = url.searchParams.get('ref') ?? repo.defaultBranch;
        const at = branchExists(repo.bare, ref) ? `refs/heads/${ref}` : ref;
        const blob = blobAt(repo.bare, at, file);
        if (!blob) return json(404, { message: 'Not Found' });
        const content = execFileSync('git', ['cat-file', 'blob', blob], { cwd: repo.bare, env: GIT_ENV, windowsHide: true });
        return json(200, { type: 'file', path: file, sha: blob, encoding: 'base64', content: content.toString('base64') });
      }
      if (path[4] === 'pulls' && path[5]) {
        const p = (pulls.get(`${path[2]}/${path[3]}`) ?? []).find((x) => x.number === Number(path[5]));
        return p ? json(200, pullJson(`${path[2]}/${path[3]}`, p)) : json(404, { message: 'Not Found' });
      }
      if (path[4] === 'branches') {
        const branch = path.slice(5).join('/');
        try {
          return json(200, { name: branch, commit: { sha: git(repo.bare, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]) } });
        } catch {
          return json(404, { message: 'Branch not found' });
        }
      }
    }
    json(404, { message: 'Not Found' });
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

  const fake: FakeGitHub = {
    apiUrl: `http://127.0.0.1:${port}`,
    gitUrl: pathToFileURL(join(root, 'git')).href,
    appId,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    tokens,
    calls,
    addRepo(fullName, repo, files) {
      const defaultBranch = repo.defaultBranch ?? 'main';
      const bare = join(root, 'git', `${fullName}.git`);
      const work = join(root, 'work', fullName);
      mkdirSync(bare, { recursive: true });
      mkdirSync(work, { recursive: true });
      git(bare, ['init', '--bare', '--quiet', `--initial-branch=${defaultBranch}`]);
      git(work, ['init', '--quiet', `--initial-branch=${defaultBranch}`]);
      git(work, ['remote', 'add', 'origin', bare]);
      repos.set(fullName, { installationId: repo.installationId, defaultBranch, bare, work });
      return fake.commit(fullName, files, { message: 'First commit' });
    },
    commit(fullName, files, opts = {}) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      const branch = opts.branch ?? repo.defaultBranch;
      const has = (() => {
        try {
          git(repo.work, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
          return true;
        } catch {
          return false;
        }
      })();
      const hasAny = (() => {
        try {
          git(repo.work, ['rev-parse', '--verify', '--quiet', 'HEAD']);
          return true;
        } catch {
          return false;
        }
      })();
      if (hasAny) {
        // The API moves branches through the REST calls, so start from what the bare repository has.
        git(repo.work, ['fetch', '--quiet', '--prune', 'origin']);
        const remote = branchExists(repo.bare, branch) ? `origin/${branch}` : `origin/${repo.defaultBranch}`;
        git(repo.work, ['checkout', '--quiet', '-B', branch, remote]);
      }
      void has;
      write(repo.work, files);
      git(repo.work, ['add', '-A']);
      git(repo.work, ['commit', '--quiet', '--allow-empty', '-m', opts.message ?? 'Change flows']);
      git(repo.work, ['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
      return git(repo.work, ['rev-parse', 'HEAD']);
    },
    fileAt(fullName, branch, path) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      const blob = blobAt(repo.bare, `refs/heads/${branch}`, path);
      return blob === undefined ? undefined : execFileSync('git', ['cat-file', 'blob', blob], { cwd: repo.bare, env: GIT_ENV, encoding: 'utf8', windowsHide: true });
    },
    log(fullName, branch) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      return git(repo.bare, ['log', '--format=%s', `refs/heads/${branch}`]).split('\n');
    },
    pulls(fullName) {
      return [...(pulls.get(fullName) ?? [])];
    },
    closePull(fullName, number, opts = {}) {
      const p = (pulls.get(fullName) ?? []).find((x) => x.number === number);
      if (!p) throw new Error(`No pull request #${number} in ${fullName}`);
      p.state = 'closed';
      p.merged = opts.merged ?? false;
    },
    openPull(fullName, pull) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      const list = pulls.get(fullName) ?? [];
      const p: FakePull = { number: list.length + 1, title: pull.title ?? `Change ${pull.head}`, body: '', head: pull.head, base: pull.base ?? repo.defaultBranch, state: 'open', merged: false, labels: [] };
      pulls.set(fullName, [...list, p]);
      authors.set(`${fullName}#${p.number}`, pull.author ?? 'octo-tester');
      return p;
    },
    statuses(fullName, sha) {
      return [...(statuses.get(`${fullName}@${sha}`) ?? [])];
    },
    head(fullName, branch) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      return git(repo.bare, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
    },
    pullRequestEvent(fullName, number, action = 'opened', opts = {}) {
      const repo = repos.get(fullName);
      const p = (pulls.get(fullName) ?? []).find((x) => x.number === number);
      if (!repo || !p) throw new Error(`No pull request #${number} in ${fullName}`);
      const headRepo = opts.fork ?? fullName;
      return {
        action,
        number,
        pull_request: {
          number,
          title: p.title,
          html_url: `https://github.example/${fullName}/pull/${number}`,
          state: p.state,
          user: { login: authors.get(`${fullName}#${number}`) ?? 'octo-tester' },
          head: { ref: p.head, sha: fake.head(fullName, p.head), repo: { full_name: headRepo } },
          base: { ref: p.base, sha: fake.head(fullName, p.base), repo: { full_name: fullName } },
        },
        repository: { full_name: fullName, default_branch: repo.defaultBranch },
        installation: { id: Number(opts.installationId ?? repo.installationId) },
        sender: { login: authors.get(`${fullName}#${number}`) ?? 'octo-tester' },
      };
    },
    pushEvent(fullName, branch) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      return {
        ref: `refs/heads/${branch}`,
        after: fake.head(fullName, branch),
        deleted: false,
        repository: { full_name: fullName, default_branch: repo.defaultBranch },
        installation: { id: Number(repo.installationId) },
      };
    },
    commitSymlink(fullName, path, target) {
      const repo = repos.get(fullName);
      if (!repo) throw new Error(`No fake repository ${fullName}`);
      git(repo.work, ['checkout', '--quiet', repo.defaultBranch]);
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo.work, env: GIT_ENV, input: target, encoding: 'utf8', windowsHide: true }).trim();
      git(repo.work, ['update-index', '--add', '--cacheinfo', `120000,${blob},${path}`]);
      git(repo.work, ['commit', '--quiet', '-m', 'Add a link']);
      git(repo.work, ['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${repo.defaultBranch}`]);
      return git(repo.work, ['rev-parse', 'HEAD']);
    },
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    },
  };
  return fake;
}
