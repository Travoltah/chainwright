/**
 * A stand-in for GitHub in tests (no network, no real app): the REST calls the connector makes, answered from local
 * bare repositories that tests commit to, and a real RSA key pair so the app's JWT is checked properly.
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

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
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
    if (path[1] === 'repos' && req.method === 'GET') {
      const repo = repos.get(`${path[2]}/${path[3]}`);
      if (path[4] === 'installation') {
        if (!jwtOk(auth)) return json(401, { message: 'Bad credentials' });
        return repo ? json(200, { id: Number(repo.installationId) }) : json(404, { message: 'Not Found' });
      }
      if (!repo || !tokenOk(auth, repo.installationId)) return json(404, { message: 'Not Found' });
      if (path.length === 4) return json(200, { full_name: `${path[2]}/${path[3]}`, default_branch: repo.defaultBranch, private: true });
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
  });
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
      if (hasAny) git(repo.work, ['checkout', '--quiet', ...(has ? [branch] : ['-b', branch, repo.defaultBranch])]);
      write(repo.work, files);
      git(repo.work, ['add', '-A']);
      git(repo.work, ['commit', '--quiet', '--allow-empty', '-m', opts.message ?? 'Change flows']);
      git(repo.work, ['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
      return git(repo.work, ['rev-parse', 'HEAD']);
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
