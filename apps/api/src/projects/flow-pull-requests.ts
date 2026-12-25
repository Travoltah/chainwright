/**
 * Studio saves as pull requests (build plan slice 5.3, ADR 0031). A flow of a project linked to GitHub is never
 * written into the checkout: it is committed to the person's own branch through the GitHub API, with one open pull
 * request per person and flow file. Later saves add commits to it; once it is merged or closed, the next save
 * starts a new branch.
 */
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { GitHubError, type GitHubApp, type PullRequest, type RepositoryFile } from '@chainwright/github';
import { parseFlow } from '@chainwright/flow-schema';
import type { Principal } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import type { Project } from '../db/types.js';
import { ApiError } from '../errors.js';
import { checkFlowContent, checkFlowPath, hashOf } from './flow-file.js';

/** The label on pull requests that contain steps the AI Author wrote. */
export const AI_LABEL = 'ai-authored';
/** The label on every pull request the studio opens. */
export const STUDIO_LABEL = 'chainwright';

/** Which steps the AI Author wrote in this save, as the studio reports them. */
export interface AiChange {
  model: string;
  steps: string[];
}

export interface PullRequestView {
  number: number;
  url: string;
  branch: string;
  /** The branch it merges into. */
  base: string;
}

/** What a save of a linked project answers. */
export interface PullRequestSave {
  file: string;
  content: string;
  hash: string;
  /** The commit the save made on the branch. */
  commit: string;
  pullRequest: PullRequestView & { opened: boolean; labels: string[] };
}

type Linked = Project & { repo_owner: string; repo_name: string; repo_branch: string; repo_path: string; repo_installation_id: string };

export function linked(project: Project): Linked {
  if (!project.repo_owner || !project.repo_name || project.repo_branch === null || project.repo_path === null || !project.repo_installation_id) {
    throw new ApiError(404, 'no_repository', `Project "${project.slug}" is not linked to a repository.`);
  }
  return project as Linked;
}

/** The file's path inside the repository. */
const repoPathOf = (p: Linked, file: string): string => (p.repo_path ? posix.join(p.repo_path, file) : file);

/** Lowercase letters, digits and dashes, for a branch name. */
function slug(text: string, max: number): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return s || 'x';
}

/**
 * A new branch for one person's change to one file: `chainwright/alice-smith/payments-cash-out-3f9a`. People are
 * named by their display name, API tokens by the start of their id.
 */
export function draftBranch(principal: Pick<Principal, 'name' | 'actor'>, file: string): string {
  const token = /^token:([0-9a-f]{8})/i.exec(principal.actor)?.[1];
  const who = slug(principal.name ?? (token ? `token-${token}` : principal.actor.replace(/^[a-z]+:/, '')), 30);
  const what = slug(file.replace(/\.flow\.ya?ml$/i, ''), 50);
  return `chainwright/${who}/${what}-${randomBytes(2).toString('hex')}`;
}

/** A GitHub failure as the API answers it; a file changed on GitHub is the same conflict as a file changed on disk. */
function toApiError(err: unknown): unknown {
  if (err instanceof GitHubError) {
    if (err.code === 'file_changed') return new ApiError(409, 'flow_changed', err.message);
    return new ApiError(err.status, err.code, err.message);
  }
  return err;
}

/** The person's open pull request for `file`, or undefined (also when it was merged or closed meanwhile). */
export async function openDraft(db: Db, app: GitHubApp, project: Linked, actor: string, file: string): Promise<{ branch: string; pull: PullRequest; base: string } | undefined> {
  const row = await db.selectFrom('flow_drafts').selectAll().where('project_id', '=', project.id).where('actor', '=', actor).where('file', '=', file).executeTakeFirst();
  if (!row || row.repo_owner !== project.repo_owner || row.repo_name !== project.repo_name) return undefined;
  const pull = await app.pullRequest(project.repo_owner, project.repo_name, row.pr_number, project.repo_installation_id);
  if (!pull || pull.state !== 'open') return undefined;
  return { branch: row.branch, pull, base: row.base_branch };
}

/** The person's open version of `file`, for the editor (`GET .../flows/source?version=mine`). */
export async function myVersion(db: Db, app: GitHubApp, project: Linked, actor: string, file: string): Promise<{ content: string; pullRequest: PullRequestView } | undefined> {
  const wanted = checkFlowPath(file);
  try {
    const draft = await openDraft(db, app, project, actor, wanted);
    if (!draft) return undefined;
    const found = await app.fileAt(project.repo_owner, project.repo_name, repoPathOf(project, wanted), draft.branch, project.repo_installation_id);
    if (!found) return undefined;
    return { content: found.content, pullRequest: { number: draft.pull.number, url: draft.pull.url, branch: draft.branch, base: draft.base } };
  } catch (err) {
    throw toApiError(err);
  }
}

/**
 * The text a save by this person builds on (build plan 12.4b): their open pull request's version of `file`, otherwise
 * the project's branch on GitHub; undefined when neither has the file.
 */
export async function latestVersion(db: Db, app: GitHubApp, project: Linked, actor: string, file: string): Promise<string | undefined> {
  const mine = await myVersion(db, app, project, actor, file);
  if (mine) return mine.content;
  try {
    const head = await app.branchHead(project.repo_owner, project.repo_name, project.repo_branch, project.repo_installation_id);
    return (await app.fileAt(project.repo_owner, project.repo_name, repoPathOf(project, checkFlowPath(file)), head, project.repo_installation_id))?.content;
  } catch (err) {
    throw toApiError(err);
  }
}

function describe(principal: Pick<Principal, 'name' | 'actor'>, ai: AiChange | undefined): string {
  const lines = [`Saved in the Chainwright studio by ${principal.name ?? principal.actor}.`];
  if (ai && ai.steps.length > 0) lines.push(`The AI Author (${ai.model}) wrote these steps: ${ai.steps.join(', ')}. Review them before merging.`);
  return lines.join('\n');
}

/**
 * Saves `content` as a commit on the person's branch and opens a pull request when they have none open for this
 * file. `hash` is the version the editor loaded (null for a new file): their open version when they have one,
 * otherwise the project's branch on GitHub. A change made meanwhile is refused, as for a folder project.
 */
export async function saveAsPullRequest(
  db: Db,
  app: GitHubApp,
  project: Linked,
  principal: Pick<Principal, 'name' | 'actor'>,
  body: { file: string; content: string; hash: string | null; ai?: AiChange | undefined },
): Promise<PullRequestSave> {
  const wanted = checkFlowPath(body.file);
  checkFlowContent(body.content);
  const { repo_owner: owner, repo_name: repo, repo_installation_id: inst } = project;
  const path = repoPathOf(project, wanted);
  try {
    const draft = await openDraft(db, app, project, principal.actor, wanted);
    let branch: string;
    let base: string;
    let current: RepositoryFile | undefined;
    if (draft) {
      ({ branch, base } = draft);
      current = await app.fileAt(owner, repo, path, branch, inst);
    } else {
      base = project.repo_branch;
      const head = await app.branchHead(owner, repo, base, inst);
      current = await app.fileAt(owner, repo, path, head, inst);
      branch = draftBranch(principal, wanted);
      checkHash(wanted, current, body.hash, undefined);
      await app.createBranch(owner, repo, branch, head, inst);
    }
    if (draft) checkHash(wanted, current, body.hash, draft.pull);

    const verb = current ? 'Update' : 'Add';
    const name = parseFlow(body.content).flow?.flow ?? wanted;
    const commit = await app.putFile(owner, repo, { path, branch, content: body.content, message: `${verb} ${path}\n\n${describe(principal, body.ai)}`, ...(current ? { sha: current.sha } : {}) }, inst);

    let pull: PullRequest;
    const labels: string[] = [];
    if (draft) pull = draft.pull;
    else {
      pull = await app.openPullRequest(
        owner,
        repo,
        {
          title: `${verb} test: ${name}`,
          head: branch,
          base,
          body: `${describe(principal, body.ai)}\n\nFile: \`${path}\`. Merge it to take the change into the project; Chainwright picks it up at the next pull.`,
        },
        inst,
      );
      labels.push(STUDIO_LABEL);
      await db
        .insertInto('flow_drafts')
        .values({ project_id: project.id, actor: principal.actor, file: wanted, repo_owner: owner, repo_name: repo, base_branch: base, branch, pr_number: pull.number, pr_url: pull.url })
        .onConflict((oc) =>
          oc.constraint('flow_drafts_one_per_person').doUpdateSet({ repo_owner: owner, repo_name: repo, base_branch: base, branch, pr_number: pull.number, pr_url: pull.url, updated_at: new Date() }),
        )
        .execute();
    }
    if (body.ai && body.ai.steps.length > 0) labels.push(AI_LABEL);
    if (labels.length > 0) await app.addLabels(owner, repo, pull.number, labels, inst);
    if (draft) await db.updateTable('flow_drafts').set({ updated_at: new Date() }).where('project_id', '=', project.id).where('actor', '=', principal.actor).where('file', '=', wanted).execute();

    return {
      file: wanted,
      content: body.content,
      hash: hashOf(body.content),
      commit,
      pullRequest: { number: pull.number, url: pull.url, branch, base, opened: !draft, labels },
    };
  } catch (err) {
    throw toApiError(err);
  }
}

/** Refuses a save based on a version other than the one there now. */
function checkHash(file: string, current: RepositoryFile | undefined, expected: string | null, open: PullRequest | undefined): void {
  const where = open ? ` in your open pull request #${open.number}` : '';
  if (expected === null) {
    if (current) throw new ApiError(409, 'flow_exists', `There is already a flow file ${file}${where}. Choose another name, or open that file to change it.`);
    return;
  }
  if (!current) throw new ApiError(409, 'flow_changed', `${file} was deleted${where || ' on GitHub'} since you opened it. Save it as a new file instead.`);
  if (hashOf(current.content) !== expected) {
    throw new ApiError(
      409,
      'flow_changed',
      open
        ? `Your open pull request #${open.number} has a newer version of ${file} than the one you changed. Reload the test to continue from your pull request, then make your change again.`
        : `Someone changed ${file} on GitHub since you opened it, so your version was not saved. Pull the repository (Pull now on the Tests page), reload the test, then make your change again.`,
    );
  }
}
