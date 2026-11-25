# CLI guide: `cw`

The `cw` command validates and runs flow files from a terminal or a CI pipeline.
Source: `apps/cli/src/main.ts`; this page must match it.

After `npm run build`, run it as `node apps/cli/dist/bin.js`, or link it once with
`npm link --workspace @chainwright/cli` and use `cw`.

## `cw validate [paths...]`

Checks flow files for mistakes without running them.

- Accepts files and folders; folders are searched for `*.flow.yaml` and `*.flow.yml`
  (skipping `node_modules`, `.git` and `dist`). With no paths it searches the current folder.
- Prints each file with ✓ (clean), ! (warnings only) or ✗ (errors), then each problem as
  `file:line  level  location: message`.
- Loads dataset files named by `data:` and reports files that are missing or unreadable (errors) and rows
  that lack a column the steps read (warnings). See [Test data](test-data.md).

```
✗ flows/bad.flow.yaml
    flows/bad.flow.yaml:4  error    steps[0]: Step "a" needs an intent in plain English or a query for the Database channel

1 file(s) checked: 1 error(s), 0 warning(s)
```

Exit code: `0` when there are no errors (warnings allowed), `1` with errors, `2` when no files are found.

## `cw run <file> [options]`

Runs one flow and prints each step as it finishes.

| Option | Meaning |
|---|---|
| `--env-file <file>` | YAML or JSON with `env:`, `data:` and `databases:` sections for this environment |
| `--junit <file>` | Also write a JUnit XML report |
| `--json` | Print the full run result as JSON instead of the step list |
| `--data <file>` | Use this dataset instead of the flow's `data:` (CSV, YAML or JSON; `file.yaml#set` for a named set). Relative to the current folder |
| `--row <n>` | Run only row `n` of the dataset (1-based); output and reports keep the row number |

### Flows with a dataset

When the flow has a `data:` section (or you pass `--data`), the flow runs once per row:

```
Running Public API user lookup (examples/flows/public-api-users.flow.yaml, 3 data row(s))

Row 1: Leanne (Gwenborough)
  ✓ get_user [API] Read the user 344 ms
  ✓ get_todos [API] Read the user's to-do list 135 ms
  → passed
...
Run passed: 3 of 3 row(s) passed, 0 failed, 0 incomplete in 1.1 s
```

When exactly one row does not pass, the summary suggests the `--row` option to rerun it. Missing columns
are reported as warnings before the run starts. JUnit reports contain one suite per row.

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

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Passed (every row, for a dataset) |
| `1` | Failed (any row, for a dataset), or the flow file has errors |
| `2` | Usage error: unknown command or option, missing file, invalid environment file, unreadable dataset, `--row` out of range |
| `3` | Incomplete: nothing failed, but some steps are plain-English only |

Treat `3` as a warning or a failure in CI according to your policy.

## Other commands

- `cw help` (or no command): usage
- `cw version`: version number
- Set `NO_COLOR=1` to turn off coloured output; colour is also off when output is not a terminal.
