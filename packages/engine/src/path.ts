/**
 * Reads values from step output with simple paths:
 *   "status", "body.state", "rows[0].balance", "$.body.items[2].id"
 */
export interface PathLookup {
  found: boolean;
  value: unknown;
}

export function splitPath(path: string): (string | number)[] {
  let p = path.trim();
  if (p.startsWith('$.')) p = p.slice(2);
  else if (p === '$') p = '';
  const out: (string | number)[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p)) !== null) {
    if (m[2] !== undefined) out.push(Number(m[2]));
    else if (m[1] !== undefined) out.push(m[1]);
  }
  return out;
}

export function getPath(root: unknown, path: string): PathLookup {
  let cur: unknown = root;
  for (const seg of splitPath(path)) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return { found: false, value: undefined };
    if (!Object.hasOwn(cur as object, seg)) return { found: false, value: undefined };
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return { found: cur !== undefined, value: cur };
}
