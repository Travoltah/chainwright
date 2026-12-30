/**
 * The `cw` command. Usage is documented in docs/guides/cli.md. Keep the two in sync.
 * Commands live in validate.ts, list.ts, run.ts, author.ts, new.ts, export.ts and import.ts; shared helpers in shared.ts and flows.ts.
 */
import { authorCommand } from './author.js';
import { recordCommand } from './record.js';
import { exportCommand } from './export.js';
import { importCommand } from './import.js';
import { listCommand } from './list.js';
import { newCommand } from './new.js';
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
  cw author <file> [author options]   Turn plain-English steps into runnable steps with AI (Claude)
  cw record <file> [record options]   Record what you do in a browser (or on a device: --mobile) as a step (a new file, or a step added)
  cw new [--template <name>] [new options]  Make a flow from a process template (no name: list them)
  cw export [paths...] --out <file.xlsx>    Write the flows as an Excel sheet, one row per step
  cw import <file.xlsx> --out <folder>      Make flows with plain-English steps from such a sheet

Record options
  --url <url | /path>     The page to start on (default: web.baseUrl from --env-file)
  --env-file <file>       Environment file: web: settings (baseUrl, browser, channel, viewport, locale), or mobile: for --mobile
  --step <id>             The new step's id (default recorded, then recorded_2, …)
  --mobile                Record a mobile step: pick what to do from the device's screen, listed here (Appium, mobile: section)

Export options
  --out <file.xlsx>       Where to write the sheet (required)
  --force                 Replace the file if it exists

Import options
  --out <folder>          Where to write the flows (required): a file per test, named as File says or <test id>.flow.yaml
  --sheet <name>          The sheet to read (default: Tests, or else the first)
  --force                 Replace flow files that exist

New options
  --template <name>       The template, e.g. cash-out; without it, cw new lists the templates
  --set <name=value>      A parameter's value (repeatable); in a terminal, cw new asks for the others
  --out <file>            Where to write the flow (default <name>.flow.yaml); it must end in .flow.yaml
  --force                 Replace the file if it exists
  --templates <folder>    Also look for <name>.template.yaml in this folder, before Chainwright's own

Author options
  --write                 Save the compiled steps into the file (default: show the proposal only)
  --step <id>             Compile only this step (repeatable); also recompiles a step
  --page <url | /path>    Ground web steps in the real page (uses web: settings from --env-file)
  --explore               Run the earlier steps for real to ground each web step in the page it starts on
  --spec <file>           Ground API steps in an API definition, e.g. openapi.yaml
  --figma <link>          Ground web steps in a Figma prototype (token in CW_SECRET_FIGMA_TOKEN)
  --model <id>            Claude model (default claude-opus-5-5)
  --effort <level>        low, medium, high (default), xhigh or max
  Needs ANTHROPIC_API_KEY (or \`ant auth login\`).

Run options
  --env-file <file>       YAML or JSON with env:, data:, databases: and web: sections for this environment
  --junit <file>          Also write a JUnit XML report (for Jenkins, GitHub Actions, GitLab)
  --json                  Print the full result as JSON instead of the step list
  --tags <a,b>            Only flows tagged a OR b; repeat the option to require several (AND)
  --exclude-tags <a,b>    Leave out flows tagged a or b
  --fail-fast             Suites: stop after the first flow that fails
  --evidence <folder>     Save screenshots, browser transcripts, requests, queries, videos and traces as files
  --headed                Show the browser while web steps run
  --update-screenshots    Save the screenshots of visual checks that differ or have no baseline as new baselines
  --video <mode>          Record a video of each browser session: off, on-failure or on (overrides web.video)
  --trace <mode>          Record a Playwright trace of each browser session: off, on-failure or on (overrides web.trace)
  --data <file>           One flow: use this dataset instead of its data: (csv, yaml, json; file.yaml#set)
  --row <n>               One flow: run only row n of its dataset (1-based)
  --parallel-rows <n>     Run up to n data rows of a flow at the same time (1-16); overrides parallelRows
  --parallel-flows <n>    Suites: run up to n flows at the same time (1-16); default one after another
  --seed <seed>           Repeat the generated values (\${gen.*}) of an earlier run; default a new seed
  --data-sets <folder>    Where data: { set: name } and { pool: name } find name.csv, .yaml, .yml or .json (default data-sets; also for validate and list)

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
      case 'author':
        return await authorCommand(rest, io);
      case 'record':
        return await recordCommand(rest, io);
      case 'new':
        return await newCommand(rest, io);
      case 'export':
        return await exportCommand(rest, io);
      case 'import':
        return await importCommand(rest, io);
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
