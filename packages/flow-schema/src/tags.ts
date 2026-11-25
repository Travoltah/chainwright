/**
 * Tag filters for choosing flows, e.g. `--tags smoke,payments --exclude-tags wip`.
 *
 * - Within one include group, a flow needs ANY of the tags (smoke,payments = smoke OR payments).
 * - Separate include groups must ALL match (--tags smoke --tags payments = smoke AND payments).
 * - A flow with ANY excluded tag is left out.
 * Matching ignores case and surrounding spaces.
 */

export interface TagFilter {
  include: string[][];
  exclude: string[];
}

function splitTags(value: string): string[] {
  return value
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

/** Builds a filter from raw option values: each --tags value is one group. */
export function parseTagFilter(includeValues: string[], excludeValues: string[] = []): TagFilter {
  return {
    include: includeValues.map(splitTags).filter((g) => g.length > 0),
    exclude: excludeValues.flatMap(splitTags),
  };
}

export function isEmptyTagFilter(filter: TagFilter): boolean {
  return filter.include.length === 0 && filter.exclude.length === 0;
}

export function matchesTags(tags: readonly string[], filter: TagFilter): boolean {
  const have = new Set(tags.map((t) => t.trim().toLowerCase()));
  if (filter.exclude.some((t) => have.has(t))) return false;
  return filter.include.every((group) => group.some((t) => have.has(t)));
}

/** Readable form for messages: "smoke or payments, and release-blocking; not wip". */
export function describeTagFilter(filter: TagFilter): string {
  const parts: string[] = [];
  if (filter.include.length) parts.push(filter.include.map((g) => g.join(' or ')).join(', and '));
  if (filter.exclude.length) parts.push(`not ${filter.exclude.join(' or ')}`);
  return parts.join('; ') || 'all flows';
}
