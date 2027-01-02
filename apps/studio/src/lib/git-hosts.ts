/**
 * The Git hosts a project can take its tests from, and each one's own words (build plan slice 24.2c, ADR 0073):
 * GitHub and Bitbucket have pull requests numbered #7, GitLab has merge requests numbered !7.
 */

/** The Git hosts a project can take its flows from. */
export type GitProvider = 'github' | 'gitlab' | 'bitbucket';

/** Each host's own words: its name, what it calls a pull request, and the mark before a request's number. */
export interface GitWords {
  host: string;
  request: string;
  mark: string;
}

const WORDS: Record<GitProvider, GitWords> = {
  github: { host: 'GitHub', request: 'pull request', mark: '#' },
  gitlab: { host: 'GitLab', request: 'merge request', mark: '!' },
  bitbucket: { host: 'Bitbucket', request: 'pull request', mark: '#' },
};

/** The words for a host; GitHub's when the host is not known (links saved before GitLab). */
export const gitWords = (provider?: GitProvider | null): GitWords => WORDS[provider ?? 'github'] ?? WORDS.github;

/** `pull request #7` on GitHub, `merge request !7` on GitLab. */
export const requestName = (number: number, provider?: GitProvider | null): string => {
  const w = gitWords(provider);
  return `${w.request} ${w.mark}${number}`;
};
