/** cw validate [paths...] */
import { EXIT, UsageError, describeIssue, findFlowFiles, paint, type Io } from './shared.js';
import { DEFAULT_DATA_SETS, loadFlowFile } from './flows.js';

export async function validateCommand(args: string[], io: Io): Promise<number> {
  const paths: string[] = [];
  let dataSets = DEFAULT_DATA_SETS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--data-sets') {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError('--data-sets needs a folder, e.g. --data-sets test-data');
      dataSets = v;
    } else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else paths.push(a);
  }
  const targets = paths.length ? paths : ['.'];
  const files = await findFlowFiles(targets, io.cwd);
  if (files.length === 0) {
    io.err(`No *.flow.yaml files found in: ${targets.join(', ')}`);
    return EXIT.usage;
  }

  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, io, dataSets)));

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
