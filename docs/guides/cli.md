# CLI guide: `cw`

The `cw` command validates, lists, runs and compiles flow files from a terminal or a CI pipeline.
Source: `apps/cli/src/` (`main.ts` dispatches to `validate.ts`, `list.ts`, `run.ts` and `author.ts`); this page must match it.

After `npm run build`, run it as `node apps/cli/dist/bin.js`, or link it once with
`npm link --workspace @chainwright/cli` and use `cw`.

## `cw validate [paths...] [--data-sets <folder>]`

Checks flow files for mistakes without running them.

- Accepts files and folders; folders are searched for `*.flow.yaml` and `*.flow.yml`
  (skipping `node_modules`, `.git` and `dist`). With no paths it searches the current folder.
- Prints each file with ✓ (clean), ! (warnings only) or ✗ (errors), then each problem as
  `file:line  level  location: message`.
- Loads dataset files named by `data:` and reports files that are missing or unreadable (errors), secret values
  in rows (errors; write `secret:<name>` instead) and rows that lack a column the steps read (warnings). Data sets
  and pools (`data: { set: name }`, `data: { pool: name }`) are read from `--data-sets <folder>`, default
  `data-sets`; a missing one is a warning, and two pool rows with the same `_key` are an error.
  See [Test data](test-data.md).

```
✗ flows/bad.flow.yaml
    flows/bad.flow.yaml:4  error    steps[0]: Step "a" needs an intent in plain English or a query for the Database channel

1 file(s) checked: 1 error(s), 0 warning(s)
```

- Reports an error when two files use the same flow `id`.

Exit code: `0` when there are no errors (warnings allowed), `1` with errors, `2` when no files are found.

## `cw list [paths...] [--tags ...] [--exclude-tags ...] [--data-sets <folder>] [--json]`

Shows the flows that paths and tag filters select, without running them: name, id, tags, file, number of
steps, channels and data rows (data sets are read from `--data-sets`, as for `cw validate`). Files with errors are listed as "can't run" with their first error.
`--json` prints the same as JSON, with every validation issue (`level`, `path`, `message`, `line`) in `issues`;
the control-plane API returns exactly these entries from `GET /v1/projects/:projectId/flows`. File paths use `/`
on every system. Exit code `0`, or `2` when no files are found.

## `cw run <file | folder>... [options]`

- **One flow file, no tag options:** runs that flow and prints each step as it finishes.
- **Several files, a folder, or tag options:** runs a **suite**: every selected flow one after another (or
  several at once with `--parallel-flows`), then a summary, one report and one exit code. See
  [Suites and tags](suites-and-tags.md).

| Option | Meaning |
|---|---|
| `--tags <a,b>` | Only flows tagged `a` or `b`. Repeat the option to require several groups (AND) |
| `--exclude-tags <a,b>` | Leave out flows tagged `a` or `b` |
| `--fail-fast` | Suites: stop after the first failed flow; the rest are listed as not run |
| `--evidence <folder>` | Save each step's evidence as files: screenshots as `.png`, browser transcripts, requests, responses and queries as `.txt`, in `<folder>/<flow id>[/row-N]/<step>-<n>-<label>`; each run's browser video and trace as `run-<n>-<label>.webm` and `.zip` |
| `--headed` | Show the browser while web steps run (overrides `web.headless`) |
| `--update-screenshots` | Visual checks that differ from their baseline, or have none, save the screenshot as the new baseline and pass (see [Web](web.md#visual-checks)) |
| `--video <mode>` | Record a video of each run's browser: `off`, `on-failure` or `on` (overrides `web.video`; see [Web](web.md#videos-and-traces)) |
| `--trace <mode>` | Record a Playwright trace of each run's browser: `off`, `on-failure` or `on` (overrides `web.trace`) |
| `--env-file <file>` | YAML or JSON with `env:`, `data:`, `databases:`, `web:` and `ussd:` sections for this environment |
| `--junit <file>` | Also write a JUnit XML report |
| `--json` | Print the full run result as JSON instead of the step list |
| `--data <file>` | One flow only: use this dataset instead of the flow's `data:` (CSV, YAML or JSON; `file.yaml#set` for a named set). Relative to the current folder |
| `--row <n>` | One flow only: run only row `n` of the dataset (1-based); output and reports keep the row number. Not for pools: each run leases whichever row is free |
| `--parallel-rows <n>` | Run up to `n` data rows of each flow at the same time (1 to 16), overriding the flows' `parallelRows`; `1` runs rows one at a time |
| `--parallel-flows <n>` | Suites: run up to `n` flows at the same time (1 to 16). Default: one after another. Use it only for flows that do not share test data |
| `--seed <seed>` | The seed for generated values (`${gen.*}`). After a run of flows with generated values, `cw run` prints its seed; pass it here to send the same values again. 1 to 64 letters, digits, `-` and `_`. Default: a new seed for every run. See [Generated values](../reference/flow-format.md#generated-values-gen) |
| `--data-sets <folder>` | Where `data: { set: name }` and `data: { pool: name }` find `name.csv`, `.yaml`, `.yml` or `.json` (one list of rows). Relative to the current folder; default `data-sets`. A flow whose data set is not there cannot run; the other flows of a suite still do. See [Test data](test-data.md#1-choose-where-the-rows-live) |

### Flows with a dataset

When the flow has a `data:` section (or you pass `--data`), the flow runs once per row:

```
Running Public API user lookup (examples/flows/public-api-users.flow.yaml, 3 data row(s))

Row 1: Emily Johnson (Phoenix)
  ✓ get_user [API] Read the user 344 ms
  ✓ get_todos [API] Read the user's to-do list 135 ms
  → passed
...
Run passed: 3 of 3 row(s) passed, 0 failed, 0 incomplete in 1.1 s
```

A flow whose `data:` is a database query reads its rows from the environment file's `databases:` before it
starts; if the query fails, returns no rows or more than 500, the flow does not run and `cw run` says why (in a
suite, it is listed with the invalid files and the other flows still run). `--data` replaces the query.

When exactly one row does not pass, the summary suggests the `--row` option to rerun it. Missing columns
are reported as warnings before the run starts. JUnit reports contain one suite per row.

A flow with `data: { pool: name }` runs `take` times, each run on a row it leases from the pool, and says so in
its first line (`2 run(s) on rows leased from the pool "agents"`). Rows are leased within this `cw run` only: its
parallel rows and flows (`--parallel-flows`) never hold the same row and wait for one to come free, but another
`cw run` at the same time does not know about them. A run that waits longer than the flow's `wait` fails with
`No row of the pool "agents" came free within 10m. Its rows are held by ...`, without running a step.

When rows run at the same time (the flow's `parallelRows`, or `--parallel-rows`), the first line says how many
(`3 data row(s), 3 at a time`) and each row is printed as one block when it finishes, so rows appear in the order
they finish. JSON, JUnit and evidence keep dataset order.

```bash
cw run flows/payments/cash-out.flow.yaml --env-file env/staging.yaml --junit reports/cash-out.xml
```

Step symbols: ✓ passed, ✗ failed, ! error, - skipped, ? not compiled (plain-English only).
Steps from `setup` and `teardown` are labelled `(setup)` and `(teardown)`.

The flow is validated first; a flow with errors is not run.

### Environment file

```yaml
env:
  coreApi: https://core.staging.example.com
  portalUser: agent-qa
data:
  msisdn: "254700000001"
databases:
  default:
    host: core-db.staging.internal
    database: core
    user: qa_reader
    passwordSecret: core_db_password    # read from CW_SECRET_CORE_DB_PASSWORD
```

| Section | Meaning |
|---|---|
| `env` | Values read as `${env.name}` |
| `data` | Values read as `${data.name}` |
| `databases` | Named connections for database steps; see [Database steps](databases.md) |
| `web` | Browser settings for web steps (base URL, browser, headless, timeouts, screenshots); see [Web steps](web.md) |
| `sms` | The SMS inbox for SMS steps: `inbox` (Telco Sim's address), `tokenSecret` (the secret holding its token), `pollInterval` (default `1s`); see [SMS steps](sms.md) |
| `mobile` | The Appium server and app for mobile steps: `server`, `app` (or `appPackage` and `appActivity`), `device`, `actionTimeout`, `screenshots`, `reset`, `capabilities`, and `username` with `passwordSecret` for device farms; see [Mobile steps](mobile.md) |
| `perf` | Load tests: `hosts` (the only hosts they may call), `maxUsers` (default 100), `maxDuration` (default `10m`), `k6` (the program; default `k6` on the PATH); see [Load tests](load-tests.md) |
| `ussd` | The USSD application for USSD steps: its callback `url`, default `serviceCode` and `msisdn`, `networkCode`, `screenTimeout`; see [USSD steps](ussd.md) |

Any other top-level section is rejected, so typos such as `envs:` are caught. Never put secrets here;
a database `password:` key is rejected.

### Secrets

Set one environment variable per secret: `CW_SECRET_<NAME>`. The name is lower-cased, so
`CW_SECRET_PIN` is `${secrets.pin}` and `CW_SECRET_CORE_API_TOKEN` is `${secrets.core_api_token}`.

```bash
export CW_SECRET_PIN=1234                 # bash
$env:CW_SECRET_PIN = "1234"               # PowerShell
```

Secret values are masked as `••••` in the step list, JSON output and JUnit reports.

## `cw author <file> [options]`

Turns plain-English steps (`intent` without channel details) into runnable steps with Claude. Shows a proposal
by default; `--write` saves it. Options: `--write`, `--step <id>` (repeatable), `--env-file`, `--page <url or /path>`,
`--explore` (run the earlier steps for real, so each web step is grounded in the page it starts on and each mobile step in the app screen it starts on; ADR 0039),
`--spec <file>`, `--figma <link>` (ground web steps in a Figma prototype; the token is read from
`CW_SECRET_FIGMA_TOKEN`; ADR 0058), `--gateway <url>` (send requests through the [LLM gateway](../operations/llm-gateway.md), which
chooses the model; reads `CW_GATEWAY_TOKEN`; not with `--provider`, `--model` or `--base-url`), `--project <slug>`
(with `--gateway`: the project whose token budget the calls count against),
`--provider <claude|openai-compatible>` (default `claude`), `--base-url <url>` (OpenAI-compatible
server, with `--provider openai-compatible`), `--api-key-env <NAME>` (the variable holding that server's key,
default `OPENAI_API_KEY`, e.g. `NVIDIA_API_KEY`), `--model <id>` (default `claude-opus-5-5`; required for
`openai-compatible`), `--effort <level>` (default `high`, Claude only), `--json`. Claude needs
`ANTHROPIC_API_KEY` or an `ant auth login` profile; an OpenAI-compatible server reads `OPENAI_API_KEY` when set. Exit codes: `0` compiled or nothing to do, `1` a step
failed, `2` usage error, `3` a step needs information. Full guide: [AI Author](ai-author.md).

## `cw record <file> [options]`

Opens a browser window and records what you do as a web step: clicks, typing, Enter and Escape, ticking boxes and
choosing from lists, with targets a person would write (a field's label or placeholder, a button's role and name),
never CSS unless nothing else finds the element. Close the window, or press Ctrl+C in the terminal, to finish. A new
file gets a flow with one step; an existing flow gets a new step at the end of `steps:`, and the rest of the file is
left as it was. Typed values that look like secrets (password fields, fields named like a PIN, token or API key, and
values shaped like keys) are written as `${secrets.<name>}`, and cw says which `CW_SECRET_...` variables to set.
Options: `--url <url or /path>` (the page to start on; default `web.baseUrl`), `--env-file <file>` (`web:`
settings: base URL, browser, channel, viewport, locale), `--step <id>` (default `recorded`, then `recorded_2`, …).
Add checks (`expect`) afterwards; the recorder writes actions only. See [Web steps](web.md#recording-steps) and
[ADR 0060](../adr/0060-web-recorder.md).

With `--mobile` it records a mobile step instead, from the app named in the `mobile:` section of `--env-file`
(`--url` does not apply). Appium cannot see your own touches, so cw lists the elements on the device's screen,
numbered, and does what you type: `tap <n>` (or just the number), `type <n> <text>` (instead of `<n>`, a name,
text, hint or test id, quoted when it has spaces: `tap "Log in"`), `back`, `enter`, `home`,
`search`, `swipe <up|down|left|right>`, `hide` (the keyboard), `list` (read the screen again), `done` to save and
`cancel` to stop without saving. It reads these lines from the terminal or from piped input, and the end of piped
input saves. The step starts with `launch` and gets `timeout: 2m`. Targets and secrets work as for web; typed text shows in a terminal,
so record with test accounts. See [Mobile steps](mobile.md#recording-mobile-steps) and
[ADR 0062](../adr/0062-mobile-recorder.md).

## `cw new [--template <name>] [options]`

Makes a flow from a process template. Without `--template` it lists the templates. Options: `--set <name=value>`
(repeatable; in a terminal, `cw new` asks for the values not given and Enter keeps the default),
`--out <file>` (default `<name>.flow.yaml`; must end in `.flow.yaml`), `--force` (replace the file if it
exists), `--templates <folder>` (also look for `<name>.template.yaml` there, before Chainwright's own). It
checks the flow it writes and lists any plain-English steps for `cw author`. Exit codes: `0` written (or
listed), `1` the template or the flow it made has mistakes, `2` usage error, including a missing value when not
in a terminal or a file that exists. Full guide: [Process templates](templates.md).

## `cw export [paths...] --out <file.xlsx> [options]`

Writes the flows in the paths (default: the current folder) to an Excel workbook for business testers: one row
per step, with the test, file, part (setup, steps or teardown), the step's sentence and id, the channel, what it
does (`intent`) and the expected result (`expected`, or the step's checks in words, such as `status is 200`).
Options: `--out <file.xlsx>` (required), `--force` (replace the file if it exists), `--data-sets <folder>` (as for
`cw validate`). Files with mistakes are left out and listed. Exit codes: `0` written, `1` a file was left out (the
others are written), `2` usage error, including a file that exists. Full guide: [Tests in Excel](excel.md).

## `cw import <file.xlsx> --out <folder> [options]`

Makes flows from a sheet: one file per test (named as the File column says, or `<test id>.flow.yaml`), with a
plain-English step per row (Step is the `name`, What it does the `intent`, Expected result the `expected`) for
`cw author` to compile. The sheet needs the columns Test, Step and Channel, in any order; rows are grouped by Test
id or Test, and a row with both empty belongs to the test above it. When File names the flow a test came from, with
the same id, its description, tags, requirement, data and context are kept. Options: `--out <folder>` (required),
`--sheet <name>` (default: Tests, or else the first sheet), `--force` (replace flow files that exist). Exit codes:
`0` written, `1` a row or test had a problem (the others are written), `2` usage error, including flow files that
exist. Full guide: [Tests in Excel](excel.md#import).

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Passed (every row and every flow) |
| `1` | Failed: any step, row or flow failed, or a flow file has errors (suites: any invalid file) |
| `2` | Usage error: unknown command or option, missing file, invalid environment file, unreadable dataset, `--row` out of range, no flows match the tags |
| `3` | Incomplete: nothing failed, but some steps are plain-English only |

Treat `3` as a warning or a failure in CI according to your policy.

## Other commands

- `cw list`: see above
- `cw help` (or no command): usage
- `cw version`: version number
- Set `NO_COLOR=1` to turn off coloured output; colour is also off when output is not a terminal.
