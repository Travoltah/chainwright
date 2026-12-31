# API guide

The control-plane API runs flows on a server: projects, environments, flows, runs, live progress and JUnit
reports over HTTP. This guide takes you from an empty stack to a finished run with `curl` and `jq`. Every
command below runs in CI against the Docker Compose stack (`npm run check:api-guide`), so it works as written.

The full reference is the OpenAPI document at `/openapi.json`. How the API works inside is in
[Control plane](../architecture/control-plane.md).

## 1. Start the API

From the repository root, create `deploy/compose/.env` with a bootstrap token, and start Postgres, Temporal, the
orchestrator (which runs the flows) and the API:

<!-- not checked -->
```bash
npm run stack:env    # writes deploy/compose/.env with random values and a bootstrap token
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d --build --wait postgres temporal orchestrator api
```

The API listens on `127.0.0.1:3000`. Compose mounts the repository's `examples` folder as the flows folder
(`/flows`) and `deploy/compose/secrets/` as the secrets folder.

```bash
API=http://127.0.0.1:3000
curl -s $API/health
```

`{"status":"ok","service":"chainwright-api","database":"ok"}` means the API and its database are ready.

## 2. Get a token

Every route except `/health` and `/openapi.json` needs `Authorization: Bearer <token>`. Use the bootstrap token
once to create a real admin token. The token is shown only in this response, so keep it:

```bash
BOOTSTRAP=$(grep '^CW_BOOTSTRAP_TOKEN=' deploy/compose/.env | cut -d= -f2)
TOKEN=$(curl -s -X POST $API/v1/tokens -H "Authorization: Bearer $BOOTSTRAP" \
  -H 'content-type: application/json' -d '{"name": "my-admin", "role": "admin"}' | jq -r .token)
AUTH="Authorization: Bearer $TOKEN"
curl -s $API/v1/tokens -H "$AUTH" | jq '.tokens[] | {name, role, prefix}'
```

Then remove `CW_BOOTSTRAP_TOKEN` from `deploy/compose/.env` and restart the API; it logs a warning while the
bootstrap token is set.

Roles, lowest first: `viewer` (read), `runner` (start runs), `author` (save flows and data sets), `admin` (projects, environments, tokens),
`owner` (delete projects, create owner tokens). A token works for one project or for all projects, and nobody can
create a token above their own role.

Ask the API who you are and what you may do. The studio uses `can` to hide actions your role does not allow:

```bash
curl -s $API/v1/me -H "$AUTH" | jq '{actor, role, canEditEnvironments: .can["environments.write"]}'
```

People signed in to the studio call the API with their Keycloak access token instead of an API token, when the API
has `CW_OIDC_ISSUER` set. Their role comes from the Keycloak client roles of `chainwright-api`
([studio guide](studio.md)), and a project can give them a different role inside it
([section 13](#13-roles-per-project-for-people)).

## 3. Create a project

A project points at a folder of flows inside the API's flows folder. In Compose, `flows` is the repository's
`examples/flows`:

```bash
curl -s -X POST $API/v1/projects -H "$AUTH" -H 'content-type: application/json' \
  -d '{"slug": "walkthrough", "name": "API walkthrough", "flowsPath": "flows"}' | jq
```

`:projectId` in every path accepts the slug (`walkthrough`) or the id. On its first start the stack also added
an **Examples** project with the same folder and a `public` environment (sample data, `CW_SAMPLE_DATA`); this guide
makes its own, so it works on any stack.

## 4. Add an environment

An environment holds what an `--env-file` holds (`env`, `data`, `databases`, `web`, `ussd`, `sms`, `mobile`, `perf`)
plus the names of the secrets it needs. `perf.k6` is refused: the workers that run load tests choose their k6 program. `PUT` creates it or replaces all of it:

```bash
curl -s -X PUT $API/v1/projects/walkthrough/environments/public -H "$AUTH" -H 'content-type: application/json' \
  -d '{"env": {"baseUrl": "https://dummyjson.com"}}' | jq '{name, env, secrets}'
```

Secret values are refused. This request answers `400` with code `secret_value` and says how to store the PIN:

```bash
curl -s -X PUT $API/v1/projects/walkthrough/environments/broken -H "$AUTH" -H 'content-type: application/json' \
  -d '{"env": {"loginPin": "1234"}}' | jq -r .error.message
```

## 5. List the flows

The same entries as `cw list --json`, with optional `tags` and `excludeTags` filters:

```bash
curl -s "$API/v1/projects/walkthrough/flows?tags=example" -H "$AUTH" | jq '.flows[] | {file, name, tags, issues: (.issues | length)}'
```

Read one flow file, as the studio's flow view does: its text, its issues with line numbers, and an outline of its
steps with the line each starts on. Use a `file` value from the list:

```bash
curl -s "$API/v1/projects/walkthrough/flows/source?file=public-api-smoke.flow.yaml" -H "$AUTH" | jq '{file, name: .listing.name, steps: [.outline[] | {id, channel, line}]}'
```

Check flow text without saving it, as if it were the file at `file` (datasets next to it are found). Problems are
the answer, with lines, not an error; nothing is stored. Any role can check:

```bash
jq -n --rawfile c examples/flows/public-api-smoke.flow.yaml '{file: "public-api-smoke.flow.yaml", content: ($c | sub("channel: api"; "channel: fax"))}' \
  | curl -s -X POST "$API/v1/projects/walkthrough/flows/validate" -H "$AUTH" -H 'content-type: application/json' -d @- \
  | jq '{valid, errors, issues: [.listing.issues[] | {level, path, line}]}'
```

Make a flow from a [process template](templates.md), as the studio's "New from a template" does: list the
templates with their parameters, then send values for the ones without a default. The answer is the flow text;
nothing is saved until you save it with `PUT .../flows/source`:

```bash
curl -s "$API/v1/projects/walkthrough/templates" -H "$AUTH" | jq '.templates[] | {name, origin, parameters: [.parameters[].name]}'
curl -s -X POST "$API/v1/projects/walkthrough/templates/p2p-transfer/flow" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"values": {"msisdn": "254700000001", "recipient": "254700000002"}}' | jq -r '.content | split("\n")[:5] | join("\n")'
```

## 6. Run a flow and wait for the result

`wait: true` answers when the run has finished. Selection works like `cw run`: `paths`, `tags`, `excludeTags`,
`row` (one dataset row of one flow), `failFast` and `parallelFlows` (how many flows run at the same time, 1 to 16;
like `--parallel-flows`):

```bash
RUN=$(curl -s -X POST $API/v1/projects/walkthrough/runs -H "$AUTH" -H 'content-type: application/json' \
  -d '{"paths": ["public-api-smoke.flow.yaml"], "environment": "public", "wait": true}' | jq -r .id)
curl -s $API/v1/runs/$RUN -H "$AUTH" | jq '{status, steps: [.steps[] | {stepId, status, durationMs}]}'
```

Each step has its assertions, extracted values and evidence (requests and responses), with secret values masked.
A web step whose element was missing also has `heal`: the element it most likely is now, if one is a clear winner
([Web guide](web.md#when-the-page-changes-self-healing)). Start the run with `"heal": "use"` to go on with that
element instead: the step then passes with `heal.used: true`, and `summary.steps.healed` counts such steps
([Keeping a run going](web.md#keeping-a-run-going-heal-use)). Proposed fixes are kept with the project: list them with
`GET /v1/projects/walkthrough/heal-proposals`, and reject one with `POST .../heal-proposals/<id>/reject` so it is not
proposed or used again, or accept one with `POST .../heal-proposals/<id>/accept`, which changes that target in the flow
file (or opens a pull request for a project linked to GitHub).
A web step with a visual check (`expect: { screenshot }`, [Web guide](web.md#visual-checks)) that has no approved
baseline, or differs from it, fails and opens a screenshot review: list them with
`GET /v1/projects/walkthrough/screenshot-reviews` (each with the screenshot, the baseline and the difference) and approve
one with `POST .../screenshot-reviews/<id>/approve` to make it the baseline later runs compare with.
Authors can record web steps in a browser the API runs on an environment's site: `POST /v1/projects/<project>/recordings`
starts one, `GET .../recordings/<id>/events` streams pictures of the page and the recorded actions,
`POST .../recordings/<id>/input` clicks, types and presses keys, and `POST .../recordings/<id>/finish` returns the flow
file with the recorded step for `PUT .../flows/source` ([Web guide](web.md#recording-steps)).
A failed run is also triaged a few seconds after it finishes: `triage` lists each failing test with what its failure
most likely is (`product_bug`, `test_needs_update`, `environment` or `flaky`, from a rule or, with the LLM gateway
set up, the model; or not classified, with why), a one-line `summary`, the
`evidence` and a `nextStep`. It is null until triage has looked at the run, and never changes the run's result.
Screenshots of web steps are kept in the evidence service; each has `download.url`, a link that opens the image
without a token for 15 minutes. Read the run again for a fresh link. When the environment sets `web.video` or
`web.trace`, the run's `recordings` list the browser videos and Playwright traces of each test (and data row) the
same way ([Web guide](web.md#videos-and-traces)).

## 7. Watch a run live

Without `wait`, the API answers `202` at once. Follow the run as server-sent events; the stream ends when the
run finishes:

```bash
RUN=$(curl -s -X POST $API/v1/projects/walkthrough/runs -H "$AUTH" -H 'content-type: application/json' \
  -d '{"paths": ["public-api-users.flow.yaml"], "environment": "public"}' | jq -r .id)
curl -sN $API/v1/runs/$RUN/events -H "$AUTH"
```

```
id: 2
event: step:start
data: {"position":0,"file":"public-api-users.flow.yaml","flowId":"examples.public-api-users","row":1,...}

id: 3
event: step:end
data: {"position":0,...,"status":"passed","attempts":1,"durationMs":180,...}
```

Events: `run:queued`, `run:started`, `step:start`, `step:end`, `run:finished`. Reconnect with
`Last-Event-ID: <id>` to get only later events. A finished run replays the same events.

## 8. Download the JUnit report and list runs

```bash
curl -s $API/v1/runs/$RUN/junit -H "$AUTH" -o "chainwright-run-$RUN.xml"
head -c 300 "chainwright-run-$RUN.xml"; echo
rm "chainwright-run-$RUN.xml"
curl -s "$API/v1/projects/walkthrough/runs?limit=5" -H "$AUTH" | jq '{runs: [.runs[] | {id, status, queuedAt}], next}'
```

When `next` is set, pass it as `?before=<next>` for the next page.

The project dashboard, as the studio shows it: recent runs, the pass rate of each flow (business process) and the
flows whose latest result is not a pass, with the first step that failed. `days` is 1 to 90 (default 30):

```bash
curl -s "$API/v1/projects/walkthrough/dashboard?days=7" -H "$AUTH" | jq '{runs: .runs.total, passRate: .runs.passRate, processes: [.processes[] | {name, passRate, last: .last.status}], failing: [.failing[] | {name, failedStep}]}'
```

Trends over a longer time need ClickHouse (start Compose with `--profile analytics` and set
`CW_CLICKHOUSE_HOST=clickhouse` in `.env`; without it they answer 503 and say so). `GET .../trends?days=90` gives each
test's pass rate and duration by day and whether it is flaky (it passed and failed on the same commit), flaky tests
first; `?environment=staging` keeps to one environment. `GET .../trends/steps?test=<flow file>` gives that test's
steps the same way ([trends and flakiness](../architecture/control-plane.md#trends-and-flakiness-built-in-slice-212-adr-0064)).

## 9. Cancel a run

A runner can cancel a run that has not finished. The API answers `202` at once; the running step stops, the
rest is skipped, cleanup steps still run, and the run ends `cancelled`:

```bash
STOP=$(curl -s -X POST $API/v1/projects/walkthrough/runs -H "$AUTH" -H 'content-type: application/json' \
  -d '{"paths": ["public-api-users.flow.yaml"], "environment": "public"}' | jq -r .id)
curl -s -X POST $API/v1/runs/$STOP/cancel -H "$AUTH" | jq '{id, status, error: .error.code}'
```

`GET /v1/runs/$STOP` then shows status `cancelled`. If the run had already finished, the answer is `409` with
code `run_finished`. A step that waits between
retries (`retry: { attempts: 20, delay: 1m }`) is cancelled at once, without waiting for its next check.

## 10. Schedule runs

A schedule starts a run on a cron expression (minute, hour, day of month, month, day of week), read in its time
zone. The selection works like a run request, and the flows and environment are read when it fires:

```bash
curl -s -X POST $API/v1/projects/walkthrough/schedules -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name": "weekday-smoke", "cron": "0 6 * * 1-5", "timezone": "UTC", "environment": "public", "paths": ["public-api-smoke.flow.yaml"]}' \
  | jq '{name, cron, timezone, nextRuns: .nextRuns[:3]}'
```

Start its run now, then pause it (`"paused": false` resumes it):

```bash
curl -s -X POST $API/v1/projects/walkthrough/schedules/weekday-smoke/trigger -H "$AUTH" | jq '{name, lastRun}'
curl -s -X PATCH $API/v1/projects/walkthrough/schedules/weekday-smoke -H "$AUTH" -H 'content-type: application/json' \
  -d '{"paused": true}' | jq '{name, paused}'
```

`GET /v1/projects/walkthrough/schedules/weekday-smoke` shows `lastRun` once the run is stored. Its runs have
`"trigger": "schedule"`. If a scheduled run cannot start (for example its environment was deleted), it is stored
as `error` with a message saying what to fix. `DELETE` removes the schedule and keeps its runs.

## 11. Secrets

Flows read secrets as `${secrets.name}`. On the server, each secret is a file in `deploy/compose/secrets/`, named
after it and holding only the value. Git ignores these files:

<!-- not checked -->
```bash
printf '%s' '4321' > deploy/compose/secrets/login_pin
```

A run reads only the secrets it needs, when it starts. Values are masked everywhere and never stored. A missing
secret makes its step fail with a message naming the file to add.

## 12. A token for CI

Give CI a `runner` token limited to one project, with an expiry:

```bash
curl -s -X POST $API/v1/tokens -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name": "jenkins-examples", "role": "runner", "project": "walkthrough", "expiresInDays": 90}' | jq '{name, role, project, expiresAt}'
```

A pipeline then starts a run with `"wait": true`, fails the build unless `status` is `passed`, and archives the
JUnit report. Revoke a token with `DELETE /v1/tokens/<id>`.

## 13. Roles per project for people

A project can give a signed-in person a role of its own, by their Keycloak username. Inside that project it replaces
their Keycloak role, higher or lower; everywhere else they keep their Keycloak role. Here `alice` becomes an Author
in this project only:

```bash
curl -s -X PUT $API/v1/projects/walkthrough/people/alice -H "$AUTH" -H 'content-type: application/json' \
  -d '{"role": "author"}' | jq '{username, role, grantedBy}'
curl -s $API/v1/projects/walkthrough/people -H "$AUTH" | jq '.people[] | {username, role}'
```

Giving and changing roles needs the Admin role in the project, and nobody gives a role above their own there or
changes someone whose role there is above theirs. `DELETE /v1/projects/walkthrough/people/alice` gives her back her
Keycloak role here. `GET /v1/me?project=walkthrough` answers with the caller's role and actions inside the project.
API tokens are not affected: they keep the role they were made with.

If your organisation's directory sends people and groups through SCIM ([control plane](../architecture/control-plane.md#scim-built-in-slice-233a-adr-0068)),
a project can also give a group a role: `PUT /v1/projects/walkthrough/groups/<group name or id>` with
`{"role": "runner"}`. Everyone in the group then has that role here, unless they have a role of their own here.
`GET /v1/groups` lists the directory's groups.

## 14. Check and export the audit log

Every change is in the audit log, and each entry is chained to the one before it, so a changed or removed entry
shows. Check the chain, and keep the head somewhere else so a later check can prove nothing was rewritten since:

```bash
curl -s $API/v1/audit/verify -H "$AUTH" | jq '{ok, entries, problem}'
HEAD=$(curl -s $API/v1/audit/verify -H "$AUTH" | jq -r '"\(.head.id):\(.head.hash)"')
curl -s "$API/v1/audit/verify?checkpoint=$HEAD" -H "$AUTH" | jq '.ok'
```

Download it, with each entry's hashes, as JSON Lines (or `?format=csv`):

```bash
curl -s "$API/v1/audit/export" -H "$AUTH" | head -n 2 | jq -c '{id, action, actor, hash}'
```

Both need an Admin with access to every project.

## Errors

Every error has the same shape, with a plain message that says how to fix it:

```json
{ "error": { "code": "environment_not_found", "message": "Environment \"prod\" does not exist in project \"walkthrough\". Pick one of: public, or create it with PUT /v1/projects/walkthrough/environments/prod." } }
```

Invalid requests (`400 invalid_request`) list every problem in `error.details.issues` as `{ field, message }`.

```bash
curl -s -X POST $API/v1/projects/walkthrough/runs -H "$AUTH" -H 'content-type: application/json' \
  -d '{"environment": "prod"}' | jq .error
```

## The OpenAPI document

```bash
curl -s $API/openapi.json | jq '.paths | keys'
```

Load `/openapi.json` into Postman, Insomnia or an OpenAPI code generator to get a client.
