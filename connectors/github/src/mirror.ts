import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { commitFolder, mirrorFolder } from '@chainwright/runs';

/**
 * Pulling a repository and checking out a commit (ADR 0030). Each project has a bare mirror; each synced commit is
 * checked out in full into its own folder, named by the commit, before anything points at it. A run that started on
 * one commit keeps reading it while a newer commit is checked out next to it.
 */

export class GitError extends Error {
  constructor(
    readonly code: 'git_missing' | 'branch_not_found' | 'fetch_failed' | 'checkout_failed',
    message: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export interface SyncRequest {
  reposDir: string;
  projectId: string;
  /** For example https://github.com/acme/payments-tests.git, or a file:// URL in tests. */
  cloneUrl: string;
  branch: string;
  /** An installation token; sent as an HTTP header, never written into the mirror's settings. */
  token?: string;
  /** The user name sent with the token; `x-access-token` (GitHub's) when left out. GitLab's is `oauth2`. */
  username?: string;
  /** How many commit checkouts to keep for the project, the new one included. Default 3. */
  keep?: number;
}

export interface SyncResult {
  commit: string;
  /** The checkout of the commit. */
  folder: string;
  /** False when the commit was already checked out. */
  checkedOut: boolean;
}

const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

/** True for a branch name Chainwright accepts: letters, digits, `.`, `_`, `-` and `/`, without `..`. */
export function isBranchName(name: string): boolean {
  return BRANCH.test(name);
}

function git(args: string[], options: { token?: string | undefined; username?: string | undefined; env?: Record<string, string> } = {}): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', ...options.env };
  if (options.token) {
    // The token goes in an environment-provided config entry, so it is in no command line and no file.
    const basic = Buffer.from(`${options.username ?? 'x-access-token'}:${options.token}`).toString('base64');
    Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` });
  }
  return new Promise((resolve, reject) => {
    execFile('git', args, { env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout.trim());
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      if (e.code === 'ENOENT') return reject(new GitError('git_missing', 'Git is not installed where the API runs, so repositories cannot be pulled. Install git (the API image includes it).'));
      const detail = (stderr || e.message).trim().split('\n').filter(Boolean).at(-1) ?? 'no details';
      reject(Object.assign(new Error(e.killed ? 'git took longer than 5 minutes' : detail), { stderr }));
    });
  });
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined;
}

/** Fetches the branch into the project's mirror and checks its commit out into its own folder. */
export async function syncRepository(req: SyncRequest): Promise<SyncResult> {
  if (!isBranchName(req.branch)) throw new GitError('branch_not_found', `"${req.branch}" is not a branch name Chainwright accepts.`);
  const mirror = await openMirror(req.reposDir, req.projectId);

  const ref = `refs/remotes/source/${req.branch}`;
  try {
    await git(['--git-dir', mirror, 'fetch', '--quiet', '--no-tags', '--depth=1', req.cloneUrl, `+refs/heads/${req.branch}:${ref}`], { token: req.token, username: req.username });
  } catch (err) {
    if (err instanceof GitError) throw err;
    const why = err instanceof Error ? err.message : String(err);
    if (/couldn't find remote ref|not our ref|invalid refspec/i.test(why)) {
      throw new GitError('branch_not_found', `The repository has no branch "${req.branch}". Check the branch name.`);
    }
    throw new GitError('fetch_failed', `The repository could not be pulled: ${why}. Check that the app can read it and try again.`);
  }
  const commit = await git(['--git-dir', mirror, 'rev-parse', '--verify', `${ref}^{commit}`]);
  const { folder, checkedOut } = await checkOut(req.reposDir, req.projectId, commit);
  await prune(dirname(folder), [commit], req.keep ?? 3);
  return { commit, folder, checkedOut };
}

export interface CommitRequest {
  reposDir: string;
  projectId: string;
  cloneUrl: string;
  /** The full id of the commit, for example a pull request's head commit. */
  commit: string;
  token?: string;
  /** The user name sent with the token, as for a branch sync. */
  username?: string;
  /** Checkouts that must stay, such as the commit the project's flows come from now. */
  protect?: string[];
  /** How many commit checkouts to keep for the project, the new one included. Default 3. */
  keep?: number;
}

/**
 * Fetches one commit by its id (as a pull request check needs) into the project's mirror and checks it out into
 * its own folder, like a branch sync. The project's own commit (`protect`) is never removed to make room.
 */
export async function checkoutCommit(req: CommitRequest): Promise<SyncResult> {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(req.commit)) throw new GitError('fetch_failed', `"${req.commit}" is not a full commit id.`);
  const mirror = await openMirror(req.reposDir, req.projectId);
  const known = await git(['--git-dir', mirror, 'cat-file', '-t', req.commit]).catch(() => '');
  if (known !== 'commit') {
    try {
      await git(['--git-dir', mirror, 'fetch', '--quiet', '--no-tags', '--depth=1', req.cloneUrl, req.commit], { token: req.token, username: req.username });
    } catch (err) {
      if (err instanceof GitError) throw err;
      const why = err instanceof Error ? err.message : String(err);
      throw new GitError('fetch_failed', `Commit ${req.commit.slice(0, 7)} could not be pulled: ${why}. Check that it is still in the repository and that the app can read it.`);
    }
  }
  const { folder, checkedOut } = await checkOut(req.reposDir, req.projectId, req.commit);
  await prune(dirname(folder), [req.commit, ...(req.protect ?? [])], req.keep ?? 3);
  return { commit: req.commit, folder, checkedOut };
}

/** The project's bare mirror, created when it does not exist yet. */
async function openMirror(reposDir: string, projectId: string): Promise<string> {
  const mirror = mirrorFolder(reposDir, projectId);
  if (!(await exists(join(mirror, 'HEAD')))) {
    await mkdir(mirror, { recursive: true });
    await git(['init', '--bare', '--quiet', mirror]);
  }
  return mirror;
}

/** Checks a commit that is in the mirror out in full into its own folder, unless that folder is there already. */
async function checkOut(reposDir: string, projectId: string, commit: string): Promise<{ folder: string; checkedOut: boolean }> {
  const mirror = mirrorFolder(reposDir, projectId);
  const projectDir = dirname(mirror);
  const folder = commitFolder(reposDir, projectId, commit);
  if (await exists(folder)) return { folder, checkedOut: false };
  const commits = dirname(folder);
  await mkdir(commits, { recursive: true });
  const tag = randomBytes(6).toString('hex');
  const tmp = join(commits, `.tmp-${tag}`);
  const index = join(projectDir, `.index-${tag}`);
  try {
    await mkdir(tmp);
    // Symbolic links are written as small text files, so a repository cannot point outside its checkout.
    await git(['--git-dir', mirror, '--work-tree', tmp, '-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', 'checkout', '--quiet', '-f', commit, '--', '.'], {
      env: { GIT_INDEX_FILE: index },
    });
    await rename(tmp, folder).catch(async (err: unknown) => {
      // Another sync checked out the same commit first; its folder is the same.
      if (!(await exists(folder))) throw err;
    });
  } catch (err) {
    if (err instanceof GitError) throw err;
    throw new GitError('checkout_failed', `Commit ${commit.slice(0, 7)} could not be checked out: ${err instanceof Error ? err.message : String(err)}.`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await rm(index, { force: true });
  }
  return { folder, checkedOut: true };
}

/** Removes the oldest commit checkouts beyond `keep`, never the protected ones. Runs snapshot their flows when they start. */
async function prune(commits: string, protect: string[], keep: number): Promise<void> {
  const names = (await readdir(commits).catch(() => [] as string[])).filter((n) => !n.startsWith('.'));
  if (names.length <= keep) return;
  const dated = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(commits, n)).catch(() => undefined))?.mtimeMs ?? 0 })));
  const old = dated
    .filter((d) => !protect.includes(d.n))
    .sort((a, b) => b.t - a.t)
    .slice(Math.max(0, keep - protect.length));
  await Promise.all(old.map((d) => rm(join(commits, d.n), { recursive: true, force: true }).catch(() => undefined)));
}

/** Removes a project's mirror and checkouts, after it is unlinked or deleted. */
export async function removeProjectRepository(reposDir: string, projectId: string): Promise<void> {
  await rm(dirname(mirrorFolder(reposDir, projectId)), { recursive: true, force: true });
}
