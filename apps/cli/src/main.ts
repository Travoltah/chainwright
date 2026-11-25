/**
 * The `cw` command. Usage is documented in docs/guides/cli.md. Keep the two in sync.
 * Commands live in validate.ts, list.ts and run.ts; shared helpers in shared.ts and flows.ts.
 */
import { listCommand } from './list.js';
import { runCommand } from './run.js';
import { EXIT, UsageError, VERSION, type Io } from './shared.js';
import { validateCommand } from './validate.js';

export { EXIT, VERSION, loadDataset, loadEnvFile, secretsFromEnv, type Io } from './shared.js';

export const HELP = `Chainwright ${VERSION}: test whole business processes across channels.

Usage
  cw validate [paths...]              Check flow files (*.flow.yaml) and their datasets for mistakes
  cw list [paths...] [tag options]    Show the flows a path and tag filter select, without running them
  cw run <file> [options]             Run one flow
  cw run <files | folders> [options]  Run several flows as a suite with one summary and report

Run options
  --env-file <file>       YAML or JSON with env:, data:, databases: and web: sections for this environment
  --junit <file>          Also write a JUnit XML report (for Jenkins, GitHub Actions, GitLab)
  --json                  Print the full result as JSON instead of the step list
  --tags <a,b>            Only flows tagged a OR b; repeat the option to require several (AND)
  --exclude-tags <a,b>    Leave out flows tagged a or b
  --fail-fast             Suites: stop after the first flow that fails
  --evidence <folder>     Save screenshots, browser transcripts, requests and queries as files
  --headed                Show the browser while web steps run
  --data <file>           One flow: use this dataset instead of its data: (csv, yaml, json; file.yaml#set)
  --row <n>               One flow: run only row n of its dataset (1-based)

Secrets
  Set CW_SECRET_<NAME> environment variables. CW_SECRET_PIN becomes \${secrets.pin}.
  Secret values are masked as •••• in all output and reports.

Exit codes
  0 passed   1 failed or invalid   2 usage error   3 incomplete (plain-English steps not compiled yet)

Docs: docs/guides/cli.md
`;

export async function main(argv: string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP);
        return EXIT.ok;
      case 'version':
      case '--version':
      case '-v':
        io.out(VERSION);
        return EXIT.ok;
      case 'validate':
        return await validateCommand(rest, io);
      case 'list':
        return await listCommand(rest, io);
      case 'run':
        return await runCommand(rest, io);
      default:
        io.err(`Unknown command "${command}". Run "cw help" to see the commands.`);
        return EXIT.usage;
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(e.message);
      return EXIT.usage;
    }
    throw e;
  }
}
