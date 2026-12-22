/** cw list [paths...] [--tags ...] [--exclude-tags ...] [--json] */
import {
  CHANNEL_LABELS,
  describeTagFilter,
  isEmptyTagFilter,
  matchesTags,
  parseTagFilter,
  type Channel,
} from '@chainwright/flow-schema';
import { EXIT, UsageError, findFlowFiles, paint, type Io } from './shared.js';
import { channelsOf, DEFAULT_DATA_SETS, listingOf, loadFlowFile, summariseErrors } from './flows.js';

export async function listCommand(args: string[], io: Io): Promise<number> {
  const paths: string[] = [];
  const tags: string[] = [];
  const excludeTags: string[] = [];
  let json = false;
  let dataSets = DEFAULT_DATA_SETS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) {
        throw new UsageError(a === '--data-sets' ? '--data-sets needs a folder, e.g. --data-sets test-data' : `${a} needs a list of tags, e.g. ${a} smoke,payments`);
      }
      return v;
    };
    if (a === '--data-sets') dataSets = value();
    else if (a === '--tags') tags.push(value());
    else if (a === '--exclude-tags') excludeTags.push(value());
    else if (a === '--json') json = true;
    else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else paths.push(a);
  }

  const targets = paths.length ? paths : ['.'];
  const files = await findFlowFiles(targets, io.cwd);
  if (files.length === 0) {
    io.err(`No *.flow.yaml files found in: ${targets.join(', ')}`);
    return EXIT.usage;
  }
  const filter = parseTagFilter(tags, excludeTags);
  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, io, dataSets)));
  const matched = loaded.filter((l) => !l.flow || matchesTags(l.flow.tags, filter));

  if (json) {
    io.out(JSON.stringify(matched.map(listingOf), null, 2));
    return EXIT.ok;
  }

  for (const l of matched) {
    if (!l.flow) {
      io.out(`${paint(io, 31, '✗')} ${l.rel}  ${paint(io, 31, `can't run: ${summariseErrors(l)}`)}`);
      continue;
    }
    const f = l.flow;
    const channels = channelsOf(f).map((c) => CHANNEL_LABELS[c as Channel]).join(', ');
    const steps = f.setup.length + f.steps.length + f.teardown.length;
    const rows = l.rows ? `, ${l.rows.length} data row(s)` : '';
    const tagText = f.tags.length ? `  ${paint(io, 36, f.tags.map((t) => `#${t}`).join(' '))}` : '';
    io.out(`${paint(io, 1, f.flow)}  ${paint(io, 90, f.id)}${tagText}`);
    io.out(`    ${l.rel} · ${steps} step(s) · ${channels}${rows}`);
  }
  const valid = matched.filter((l) => l.flow).length;
  io.out('');
  const what = isEmptyTagFilter(filter) ? `${valid} flow(s) found` : `${valid} flow(s) match ${describeTagFilter(filter)}`;
  io.out(`${what}${matched.length > valid ? `, ${matched.length - valid} file(s) can't run` : ''}`);
  return EXIT.ok;
}
