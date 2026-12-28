# 0048: Web steps heal from stored element fingerprints, changes go through review, and a Triage agent classifies failures

- Status: Accepted
- Date: 2026-12-22

## Context

A web step names its element the way a person would (ADR 0014): `{ role: button, name: Log in }`. When a page
changes (a button is renamed from "Log in" to "Sign in", a field loses its label, a test id is removed), the step
stops with "Could not find button "Log in"". Today someone opens the run, works out what moved and edits the flow
file. With many flows and frequent releases, this upkeep is most of the cost of web tests (build plan M12).

A second cost is reading failures. Someone has to decide, for every failed test, whether it found a real bug,
needs updating, hit a broken environment or failed at random, before anyone acts on it.

Constraints:

- **ADR 0001.** A green run makes no AI calls, and every AI change is a reviewable diff in the flow file. A healed
  locator must never silently change what a test checks.
- **ADR 0014.** It separates "element missing" from "not ready", "page did not load" and a check that did not
  match. Only the first is a sign that the page changed under the test.
- **ADR 0007.** Similarity search uses pgvector in the main Postgres, not a separate vector store.
- **ADRs 0020 to 0022.** Model calls go through the LLM gateway, which routes by task (`heal` and `triage` are
  already reserved), redacts personal data and applies budgets.
- `cw run` keeps working without the control plane.
- Healing must not hide product bugs. A missing "Payment successful" message is a failure, not a renamed element.

## Decision

### 1. Fingerprints: what a passing step remembers about its element

When a web action finds its element and the step passes, the web adapter records the element's **fingerprint**.
It is collected in the page by a short script, in the same browser session, after the action's locator resolved:

| Part | What is kept |
|---|---|
| Target | The target as written in the flow, and the action (`click`, `fill`, ...) |
| Role | Explicit `role` or the implicit role of the tag (`button`, `textbox`, `link`, ...), and the tag name |
| Name | The accessible name (`aria-labelledby`, `aria-label`, associated `<label>`, text, `title`, `alt`) |
| Text | Visible text, trimmed to 200 characters |
| Attributes | An allow-list only: `id`, `name`, `type`, `data-testid`, `placeholder`, `aria-label`, `title`, `alt`, and the path of `href` (no query string). Never `value` |
| Nearby labels | The nearest heading, `legend` or field label above or around it, and the accessible names of its landmark ancestors (`form`, `dialog`, `table`, `nav`, ...), up to three |
| Position | Its box as a fraction of the viewport, and its index among elements with the same role on the page |
| Page | URL path (no query string) and title |

Values are masked with the run's secret masking before they leave the adapter, as with every other piece of run
evidence. Field values are never recorded. Fingerprints contain page text, so they are stored and protected like
run evidence: per project, readable with the run's read permission.

Recording costs a few milliseconds per action and makes no model calls, so green runs still make none (ADR 0001).

*As built (12.2):* the fingerprint is read just before the action, because the action may change the page or remove
the element. It is read only for actions that can heal (section 2). The "before" picture is a PNG of the element
itself, taken then. A screenshot of the whole step would show the page after the action, often without the
element. Role and name come from Playwright's aria snapshot of the element. The rest comes from one script in the
page.

The control plane stores the **latest** fingerprint per project, flow file, step id and action index in a new
`element_fingerprints` table, with the run, the environment and the time it was taken. It also stores the screenshot
of that passing step as the "before" picture for reviews. `cw run` without the control plane does not record
fingerprints and does not heal.

The table has a nullable pgvector `embedding` column and the name of the model that made it (ADR 0007). The column
has no fixed size, because embedding models differ, and no index: a heal compares one fingerprint with the
elements of one page, and triage reads one project's history, so the rows that matter are found by key, not by
nearest-neighbour search. An index is added when a measured query needs one. CI's Postgres moves to the same
`pgvector/pgvector:pg16` image Compose uses, and the migration runs `CREATE EXTENSION IF NOT EXISTS vector`.

### 2. When a step may heal

Healing starts only when **all** of these hold:

- the step is a web step and its action could not find its element ("element missing" in ADR 0014). An element
  that was found but was not ready, a page that did not load, and two or more matches are not healed;
- the action is `click`, `fill`, `select`, `check`, `uncheck`, `press` or `read`. **`expect` and `waitFor` never heal**: their
  element is what the test checks, and finding "something similar" would turn a product bug into a pass;
- a fingerprint is stored for that step and action;
- healing is not `off` (section 4).

### 3. Matching: rules first, then similarity

The engine asks a **healer** for a candidate. The healer is an optional interface passed to the runner, like the
pool leaser (ADR 0047), so `packages/engine` stays free of databases and HTTP. The API and the orchestrator supply
one that reads fingerprints and calls the gateway.

1. **Collect.** One in-page script lists visible, enabled elements whose role is in the same family as the
   fingerprint's role (button-like, field-like, link, option, checkbox and so on), with the same parts as a
   fingerprint. At most 500 elements are compared.
2. **Score by rules.** Each candidate gets a score from 0 to 1, a weighted sum of:
   - equal test id, `id` or `name`;
   - similarity of accessible name, text and label (normalised words, edit distance for short strings);
   - the same nearby labels and landmark ancestors;
   - the same attributes from the allow-list;
   - closeness of position and of index among its role.

   Every part is kept as evidence: for example, "test id equal; name 'Sign in' vs 'Log in' 0.33; same form 'Agent
   login'; same position". The weights are constants in code, with tests on fixed pages.
3. **Similarity, when available.** If the gateway has an `embed` route, the fingerprint and the 20 best candidates
   by rules are described as short text (role, name, text, labels, ancestors) and embedded through a new gateway
   endpoint `POST /v1/embed`. It has the same token, redaction, budgets and audit as `/v1/complete`, and it calls
   OpenAI-compatible `/embeddings` providers: OpenAI, Ollama, vLLM, LM Studio and others. The fingerprint's
   embedding is computed the first time a heal needs it and then stored on its row. The final score is 0.6 × rules
   + 0.4 × cosine similarity. Without an `embed` route the score is the rules alone, and that is the default.
4. **Decide.** The best candidate is accepted only when its score is at least **0.80** and at least **0.10** above
   the next one. Otherwise there is no candidate, and the three best are kept as evidence for triage.
5. **Write the new target.** An accepted candidate gets a target in the people-style forms, in this order, and the
   first that matches **exactly one** element on the failing page is used: `{ role, name }`, `{ label }`,
   `{ testId }`, `{ placeholder }`, `{ text }`, `{ title }`/`{ alt }`. Any `within` of the old target is kept when the
   new one still resolves inside it. A CSS selector is never proposed. If no form is unique, there is no candidate.

*As built (12.4):* proposals are stored as section 5 says, keyed by `to_key` (the new target as JSON), so the same fix
found again updates one row; stale rows open again when found again, rejected rows never do (nor, since 12.4b,
accepted ones: a linked project keeps failing until its pull request is merged). The routes
are `GET /v1/projects/:project/heal-proposals` (`?status=`) and `POST .../heal-proposals/:id/reject`. The "before"
picture is the element picture from its fingerprint, copied when the proposal is stored; "after" is the step's
"Likely fix outlined" screenshot as stored evidence. A rejected fix makes the heal give no candidate, with the reason
that a person rejected it. Accepting comes in 12.4b, the studio's queue in 12.4c.

*As built (12.4b):* `POST .../heal-proposals/:id/accept` (`flows.write`) reads the flow as a save would build on it:
the file in the flows folder, or for a linked project the person's open pull request or else the project's branch
on GitHub. The YAML document finds the action, and the file must still have the old target there (compared as parsed
targets, so key order and quoting do not matter); then only that target's span of text is replaced, in the same
style (a flow map stays one line, a block map stays a block at its indent), so comments and every other line are
unchanged. Stored targets come back from `jsonb` with their keys reordered, so the new one is written in the flow
format's key order. The change is written with the file's hash, or saved as a commit and pull request through the
studio's save path (ADR 0031). When the old target is gone, the proposal becomes `stale`, nothing is written, and the
answer is 409 `proposal_stale` with the reason. Accepting also marks other open proposals for the same action stale.
Audited as `heal.accept` with the pull request when there is one.

*As built (12.4c):* the studio's **Proposed fixes** page loads every proposal (`?status=all`) and filters by status
itself, so each filter shows its count. "Before" is the fingerprint's element picture inline; "after" is the stored
screenshot through its signed link. Accepting redirects back with the proposal id (and a linked project's pull
request number) in the query string, and the page words the outcome from the proposal it loads, so no text from the
address is shown. The run page loads proposals only when a step has a heal candidate, and links that step to the
proposal with the same file, step, action and target (compared without regard to key order).

*As built (12.3e):* schedules store `heal` in their selection, so every run they start has it; the MCP server's
`start_run` takes it and reports healed steps; the studio's run form has **If an element is missing**, and the run
page marks healed steps and counts them. The CLI has no `--heal`.

*As built (12.3d):* the run option is `heal` on `POST /v1/projects/:project/runs`, stored in the run's selection
and read by both executors. Healed targets live in the web adapter's run memory, which is per flow run: later steps
and retries reuse them, while each data row heals on its own (the same result, found again). A healed or carried
action records no fingerprint, so an unreviewed element never replaces the stored one. A step keeps the first heal
it used in `heal` (`used`, and `carried` when an earlier step found it). Schedules, the MCP server and the studio
take the option in 12.3e; the CLI does not, because `cw run` has no fingerprints.

*As built (12.3c):* meaning is compared for names, not mixed into the score. For the 20 best elements by rules
that have an accessible name, the name is embedded (and the fingerprint's name, stored on its row with the model
name and reused while the fingerprint and the model stay the same), and the name feature becomes the better of the
spelling score and the cosine similarity. The planned 0.6 × rules + 0.4 × similarity could not find a renamed
button: the name is nearly half of a plain button's rules score, so a perfect match in meaning still left it below
0.80. Comparing names by meaning finds "Log in" reworded to "Continue" when the form, labels and attributes still
agree, and cannot rescue an element in the wrong place. A healer without an embedding model, a gateway without an
`embed:` section, or a failing embedding call gives the rules result. The API and the orchestrator (new
`CW_GATEWAY_URL` and `CW_GATEWAY_TOKEN`) call the gateway with the project's slug, and an embedding call gives up
after 8 seconds, within healing's 10-second budget.

*As built (12.3b):* the embedding model is a separate `embed:` section of the gateway file rather than a route,
because the dashboard's routes and catalogue are chat models. `POST /v1/embed` answers `embed_not_configured` without
it.

*As built (12.3):*
- **Weights:** test id 0.3, `id` 0.15, `name` attribute 0.15, accessible name 0.3, text 0.1 (when it differs from the
  name), labels 0.15, containers 0.15, other attributes 0.1, place 0.05, index 0.05. The score is the weighted share of
  the features the fingerprint has.
- **Collection:** the page's role and name for candidates are worked out by the in-page script, close to Playwright's
  for common elements.
- **Result:** the outcome is kept on the step (`heal` in the run detail) until the review queue (12.4) stores proposals.
  The run option `heal` arrives with `use` in 12.3d (API runs) and 12.3e (schedules, MCP, studio); until then only the
  environment's `web.heal` chooses.

No generative model takes part in this version. The `heal` route stays reserved for a later choice between close
candidates.

Healing gives up after 10 seconds. The step then ends as it would have without healing.

### 4. Policy: suggest by default, use only when set to, never write files without review

A new web setting `heal` (in the flow's `web:` block) and a run option `heal` (API, CLI `--heal`, schedules) choose
the mode. The run option wins when both are set.

| Mode | When an element is missing and a candidate is found |
|---|---|
| `off` | Nothing is looked for. The step errors as today. |
| `suggest` (default) | The step still errors and the run fails. The candidate is recorded as a **proposed fix**, and the step's message says one is waiting for review. |
| `use` | The action is tried again with the candidate's target. If it succeeds, the step **passes, marked healed** (old target, new target, score). For the rest of **this run**, every step of the same flow file that uses the old target uses the new one. This covers later steps, data rows and retries. The fix is proposed for review as well. |

- A healed step counts as passed for the run's status and exit code. The run summary, the JSON report and the run
  page list healed steps, and JUnit adds a `healed` property and a line in `system-out` to the test case, so CI
  shows that the test only passed through a heal.
- A heal never carries over to the next run. The next run uses the flow file as it is until a person accepts the
  fix.
- Flow files are never changed by a run. They change only when a person accepts a proposal (section 5).

### 5. The review queue

- Proposed fixes are stored per project in a `heal_proposals` table: the flow file, step id and action index, the
  old and new target, the score and its evidence, the three best candidates, the run that found it, the "before"
  screenshot (from the fingerprint's passing run) and the "after" screenshot (the failing page with the candidate
  outlined), and a status: `proposed`, `accepted`, `rejected` or `stale`.
- The same step and new target found again by later runs update one open proposal (a count and the latest run),
  instead of adding another.
- Listing needs the run read permission. Accepting and rejecting need `flows.write` (Author) and are audited
  (`heal.accept`, `heal.reject`).
- **Accepting** changes only that target in the flow file, through the same YAML edit that keeps comments and
  layout as the studio's editor (ADR 0027). A project linked to GitHub gets a pull request, one per person and flow
  file (ADR 0031). Before writing, the API checks that the file still has the old target at that step. If not, the
  proposal becomes `stale` and nothing is written.
- **Rejecting** is remembered for that step and new target. The same candidate is not proposed again for that step,
  and in `use` mode it is not used. Other candidates can still be proposed.

### 6. The Triage agent

After a run that has failed or errored tests finishes, the control plane triages each failing test.

- **Inputs:**
  - the failing step: channel, action, target, status and message (masked);
  - the step's evidence as text: HTTP status and body excerpt, transcript, DOM excerpt around the target;
  - the heal result: candidate, or none with its best three;
  - the environment;
  - the test's last 20 results in that environment, with their messages.

  Screenshots are not sent in this version.
- **Rules first.** Some failures need no model:

  | Failure | Category |
  |---|---|
  | Connection refused, DNS failure, TLS failure, or a 502, 503 or 504 from the system under test | `environment` |
  | A heal candidate was found | `test_needs_update` |
  | The same test passed and failed in the last 20 results with the same code and environment, and no rule above fits | `flaky` |

  A rule's result has confidence 0.9 and names the rule as its reason.
- **Then the model.** Otherwise, the inputs and any rule hints go to the gateway's `triage` route, with a JSON
  Schema for the answer:
  - `category`: `product_bug`, `test_needs_update`, `environment` or `flaky`;
  - `confidence`, from 0 to 1;
  - `summary`: one plain sentence;
  - `evidence`: short points;
  - `next_step`: what to do next.

  Redaction and budgets apply as for every gateway call. Without a gateway, only the rules classify, and a failure
  no rule fits shows "Not classified".
- **Limits:** failures with the same step and message in one run share one triage call, and at most 10 calls are
  made per run.
- **Never on the result:** triage runs after the run's result is final and never changes a status or exit code.
- **Where it shows:**
  - the run page shows the category, confidence, summary and evidence for each failing test;
  - the API returns them with the run;
  - Jira issues (ADR 0033) include them. The Jira outbox item is written when triage finishes, or after 60 seconds
    without it, so a slow model does not hold up the issue.
- **Runs in Temporal** triage in an activity after `finishRun`. Runs in the API process triage in the background
  after the run finishes.

*As built (12.5):* one background sweep in the API (`RunTriager`, every poll interval) triages runs from both
executors, like the Jira defect reporter, instead of an activity in the orchestrator: the API already reads the
database the orchestrator writes, and the model call (12.5b) can use the API's gateway settings. `runs.triaged_at`
marks a run done; runs that finished before migration `0017_run_triage` count as triaged. A failing test is its
first failing step, as for Jira. "The same test passed and failed with the same code" is read as: in its last 20
results in that project and environment, the test failed at the same step and then passed in a later result. Code
versions are not compared, because folder projects have none; the order is what tells a failure that comes and goes
from one that started and stayed. Network failures now keep their cause in step messages (`fetch failed: connect
ECONNREFUSED ...`), which the `unreachable` rule reads. Until 12.5b, failures no rule fits are stored as not
classified.

*As built (12.5b):* `triageRun` takes a model for the run's project; the API passes a `GatewayClient` for the
project's slug when it has `CW_GATEWAY_URL`, with 60 seconds per call. The runs package needs only a small
`TriageModel` interface, so it does not depend on `@chainwright/llm`. The rule hints are facts from the history (how
often the test passed, how the result before this one ended) and from a heal that found no clear match (the closest
elements). The model's answer is checked (a known category, a summary); confidence is kept between 0 and 1 and the
evidence to five points. A refusal, a cut-off answer, an answer that does not fit, or a gateway error leaves the
failure not classified, with the reason in its summary, and the run is still marked triaged.

*As built (12.5c):* the defect reporter queues a failed run's defects once `runs.triaged_at` is set or 60 seconds
after the run finished (`TRIAGE_WAIT_MS`), and each defect report carries its test's triage when it was classified;
the Jira connector writes it as *Triage: <category> (<confidence>% sure, by a rule | by the model): <summary>* and the
next step, in new issues and in comments. The run page shows each failing test's triage in the summary and on its
failing step; while a failed run has no triage yet, the page looks again every two seconds, for up to two minutes.

## Consequences

- **What gets easier:**
  - A renamed button, link or field no longer needs someone to work out what moved. The run says what it most
    likely is now, with evidence and before and after pictures, and a person accepts or rejects the change in
    one click.
  - Teams that want unattended runs to keep passing through small changes set `heal: use`. CI still shows which
    tests only passed through a heal, and the file only changes after review.
  - Every failed test gets a first opinion on whose problem it is.
- **Green runs stay the same.** They still make no model calls and are a little slower: one short script per web
  action.
- **What gets harder:**
  - Fingerprints store page text. They are masked like evidence and readable only with run access, but they are
    another place where page content lives.
  - CI needs the pgvector Postgres image.
  - Matching quality depends on weights in code. They are tuned with tests on fixed pages, not learned.
  - Rules-only matching misses changes where the name, text and attributes all changed. Similarity helps only
    when an `embed` route is configured.
- **Work this creates:** build plan slices 12.2 to 12.5:
  - fingerprints;
  - rule-based candidates in `suggest` mode;
  - embeddings through the gateway;
  - healing within a run (`use`);
  - the review queue;
  - triage.

## Alternatives considered

- **Let a model pick the new element from the DOM and a screenshot on every heal.** It is more flexible, but every
  failure becomes a slow, costly and non-deterministic call that is hard to explain. Rules and embeddings give a
  score and evidence a reviewer can check. A model may later choose between close candidates under the `heal`
  route.
- **Store several locators per step (self-healing by fallback lists).** It makes flow files longer and harder to
  read, and the fallbacks rot the same way. Fingerprints live outside the file and refresh on every passing run.
- **Apply heals to flow files automatically.** This breaks ADR 0001: a test could quietly start checking something
  else. Every file change goes through review.
- **Heal checks (`expect`, `waitFor`) as well.** It would turn real product bugs into passes. Checks are what a test
  is for.
- **A dedicated vector database.** It is not needed at this size (ADR 0007).
- **Embeddings from the Claude API.** Anthropic does not offer an embeddings endpoint. The gateway's `embed` route
  calls an OpenAI-compatible provider, which can be self-hosted (Ollama, vLLM), so teams that keep data in-house
  can still use similarity.
- **Triage by model only.** Clear cases (the system under test is down, a heal was found) do not need a model. The
  rules make them free and give the same answer every time, so recorded-answer tests stay simple.
