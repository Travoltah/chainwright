/**
 * Where a project's flows are (ADR 0030): a folder inside CW_FLOWS_ROOT, or the checkout of the commit a linked
 * Git repository was last synced to, inside CW_REPOS_DIR. Shared by the API and the orchestrator, so listings, runs
 * and schedules all read the same files.
 */
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isInside } from '@chainwright/engine';
import { projectFolder, RunSelectionError } from './selection.js';

/** The folders the flows can be in. Either may be missing in a process that does not need it. */
export interface FlowLocations {
  /** CW_FLOWS_ROOT: folder projects. */
  flowsRoot?: string | undefined;
  /** CW_REPOS_DIR: mirrors and commit checkouts of linked repositories. */
  reposDir?: string | undefined;
}

/** The project columns that say where its flows are. */
export interface ProjectSource {
  id: string;
  slug: string;
  flows_path: string;
  repo_provider?: string | null;
  repo_owner?: string | null;
  repo_name?: string | null;
  repo_path?: string | null;
  repo_commit?: string | null;
}

export interface ProjectFlows {
  /** The project's flows folder. */
  folder: string;
  /** No flow or dataset may be read from outside this folder. */
  root: string;
  /** The commit the flows come from, for a project linked to a repository. */
  commit: string | null;
}

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The folder that holds one commit's checkout of a project's repository. */
export function commitFolder(reposDir: string, projectId: string, commit: string): string {
  if (!COMMIT.test(commit)) throw new Error(`"${commit}" is not a full commit id.`);
  return join(resolve(reposDir), projectId, 'commits', commit);
}

/** The project's mirror of its repository (a bare Git repository). */
export function mirrorFolder(reposDir: string, projectId: string): string {
  return join(resolve(reposDir), projectId, 'mirror.git');
}

/** Where the project's flows are now. Throws RunSelectionError (409) with a plain message when they cannot be read. */
export async function projectFlows(locations: FlowLocations, project: ProjectSource): Promise<ProjectFlows> {
  if (!project.repo_provider) {
    if (locations.flowsRoot === undefined) {
      throw new RunSelectionError(409, 'no_flows_root', `Project "${project.slug}" keeps its flows in a folder, but this service has no flows folder. Set CW_FLOWS_ROOT and restart it.`);
    }
    return { folder: await projectFolder(locations.flowsRoot, project), root: resolve(locations.flowsRoot), commit: null };
  }

  const repo = `${project.repo_owner}/${project.repo_name}`;
  if (locations.reposDir === undefined) {
    throw new RunSelectionError(409, 'no_repos_dir', `Project "${project.slug}" takes its flows from ${repo}, but this service has no repositories folder. Set CW_REPOS_DIR (the same folder on the API and the orchestrator) and restart it.`);
  }
  if (!project.repo_commit) {
    throw new RunSelectionError(409, 'repository_not_synced', `Project "${project.slug}" has not been synced with ${repo} yet. Sync it with POST /v1/projects/${project.slug}/repository/sync.`);
  }
  const root = commitFolder(locations.reposDir, project.id, project.repo_commit);
  const folder = resolve(root, project.repo_path ?? '');
  if (!(await isInside(root, folder))) {
    throw new RunSelectionError(409, 'flows_path_outside_root', `Project "${project.slug}" reads flows from "${project.repo_path}", which leads outside its repository.`);
  }
  const info = await stat(folder).catch(() => undefined);
  if (!info?.isDirectory()) {
    const where = project.repo_path ? `the folder "${project.repo_path}" in ${repo}` : `the checkout of ${repo}`;
    throw new RunSelectionError(
      409,
      'checkout_missing',
      `Project "${project.slug}" takes its flows from ${where} at commit ${project.repo_commit.slice(0, 7)}, but it is not on this service's disk. ` +
        `Sync again with POST /v1/projects/${project.slug}/repository/sync, and check that CW_REPOS_DIR is the same folder on the API and the orchestrator.`,
    );
  }
  return { folder, root, commit: project.repo_commit };
}
