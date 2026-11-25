/** cw validate [paths...] */
import { EXIT, describeIssue, findFlowFiles, paint, type Io } from './shared.js';
import { loadFlowFile } from './flows.js';

export async function validateCommand(paths: string[], io: Io): Promise<number> {
  const targets = paths.length ? paths : ['.'];
  const files = await findFlowFiles(targets, io.cwd);
  if (files.length === 0) {
    io.err(`No *.flow.yaml files found in: ${targets.join(', ')}`);
    return EXIT.usage;
  }

  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, io)));

  // Flow ids must be unique across files, or reports and suites become ambiguous.
  const firstById = new Map<string, string>();
  for (const l of loaded) {
    if (!l.flow) continue;
    const earlier = firstById.get(l.flow.id);
    if (earlier) {
      l.issues.push({
        level: 'error',
        path: 'id',
        message: `Flow id "${l.flow.id}" is already used by ${earlier}`,
        line: l.lineOf(['id']),
      });
    } else {
      firstById.set(l.flow.id, l.rel);
    }
  }

  let errors = 0;
  let warnings = 0;
  for (const l of loaded) {
    const e = l.issues.filter((i) => i.level === 'error').length;
    errors += e;
    warnings += l.issues.length - e;
    const mark = e > 0 ? paint(io, 31, '✗') : l.issues.length > 0 ? paint(io, 33, '!') : paint(io, 32, '✓');
    io.out(`${mark} ${l.rel}`);
    for (const i of [...l.issues].sort((a, b) => (a.line ?? 0) - (b.line ?? 0))) io.out(describeIssue(l.rel, i, io));
  }
  io.out('');
  io.out(`${files.length} file(s) checked: ${errors} error(s), ${warnings} warning(s)`);
  return errors > 0 ? EXIT.failed : EXIT.ok;
}
