# Web studio

The studio is the web interface for business testers and test leads (`apps/studio`, Next.js). People sign in with
Keycloak, and everything they do goes through the [API](api.md), which checks their role on every request
([ADR 0026](../adr/0026-studio-sign-in-with-keycloak.md)).

The studio has projects, each with a dashboard, its tests (to read, run, write in plain English and arrange in a
diagram next to their YAML), runs and environments.

## Start it locally

The quickest way is [Getting started: the full stack](getting-started.md#the-full-stack). Step by step:

1. In `deploy/compose/.env`, set `KEYCLOAK_ADMIN_PASSWORD` and `CW_STUDIO_SESSION_SECRET` (at least 32 random
   characters, for example from `openssl rand -base64 32`), with the other values from `.env.example`.
2. Start the stack:

   ```
   docker compose -f deploy/compose/docker-compose.yml up -d --build postgres keycloak temporal evidence orchestrator api studio
   ```

   On its first start Keycloak imports the `chainwright` realm from `deploy/compose/keycloak/`: the
   `chainwright-studio` and `chainwright-api` clients and the five roles. It has no users.
3. Create test users, one per role, each with a new random password shown once:

   ```
   npm run keycloak:dev-users                  # dev-viewer, dev-runner, dev-author, dev-admin, dev-owner
   npm run keycloak:dev-users -- viewer admin  # only these
   ```

   Running it again resets the passwords. These users are for local development only.
4. Open http://localhost:3001 and sign in.

To work on the studio itself, run Keycloak and the API in Compose and the studio with hot reload:

```
cd apps/studio
CW_STUDIO_OIDC_ISSUER=http://localhost:8080/realms/chainwright CW_STUDIO_SESSION_SECRET=<32+ characters> npm run dev
```

## Projects and environments

**Projects** (the home page) lists every project you can see. Admins and Owners create one with **New project**:
a name, a slug (suggested from the name; it cannot change later) and the tests folder (suggested as
`flows/<slug>`, inside the folder the API reads). **Project settings** changes the name and tests folder; only an
Owner can delete a project, by typing its slug to confirm. Deleting a project removes its environments, schedules
and run history in Chainwright, never the test files. Opening a project opens its [dashboard](#dashboard).

A project's **Environments** page lists where its tests run. Open one to see it; Admins and Owners change it in
the same place:

- **Settings**: name and value rows, used in tests as `${env.name}`. A value that was a number, true or false,
  a list or a map stays one.
- **Secrets**: names only, such as `login_pin`. The values stay in the secret store; tests use `${secrets.name}`.
- **Test data, databases, web, USSD, SMS, mobile and load test settings**: the `data:`, `databases:`, `web:`,
  `ussd:`, `sms:`, `mobile:` and `perf:` sections as YAML, as in an env file ([USSD steps](ussd.md#the-environment),
  [SMS steps](sms.md), [Mobile steps](mobile.md#2-configure-it-in-the-environment-file),
  [Load tests](load-tests.md#2-allow-the-hosts-in-the-environment)). `perf.k6` is refused here: the workers choose it.

When something is wrong, the studio keeps what you typed and puts each problem next to the row or field it is
about: a setting that holds a password (move it to Secrets), a secret name with capitals or spaces, two rows with
the same name, YAML that does not parse, or a slug the API refuses. **New environment** never replaces an existing
environment with the same name. Viewers, Runners and Authors see the same pages read-only.

### Tests from GitHub, GitLab or Bitbucket

**Project settings → Tests from a Git repository** links a project to a branch of a GitHub repository, a GitLab
project or a Bitbucket Cloud repository (Admins and Owners): the **Git host**, the repository as `owner/name` (on GitLab the group can have subgroups,
`acme/qa/payments-tests`) or its address, an optional branch and an optional folder inside it. Once linked, the
section is called **Tests from GitHub**, **Tests from GitLab** or **Tests from Bitbucket**, and the studio uses the
host's own words everywhere: pull request #7 on GitHub and Bitbucket, merge request !7 on GitLab. The studio
pulls it and checks the folder before saving, and puts any problem next to its field. Once linked, the section
shows the repository, branch and the commit the tests come from, with when it was pulled and why the last pull
failed, if it did. **Pull now** (Runners and above) pulls straight away; **Change the repository, branch or folder**
and **Unlink the repository** (back to the tests folder) are for Admins and Owners. Setting up the host comes first:
see [Tests from GitHub](github.md), [Tests from GitLab](gitlab.md) or [Tests from Bitbucket](bitbucket.md).

**Project settings → Pull request checks** (**Merge request checks** on GitLab, for a linked project) says in one sentence what runs on pull requests
into the branch, or that checks are off. Admins and Owners choose the folders or files, tags to include or leave
out, the environment, how many tests run at the same time and whether to stop at the first failure, and can turn
checks off
([ADR 0032](../adr/0032-pull-request-checks.md)). Each pull request then runs those tests from its own commit and
shows the result on the host; a run a pull request started shows the pull request, its commit and its author
([Tests from GitHub](github.md#5-pull-request-checks), [Tests from GitLab](gitlab.md#4-merge-request-checks), [Tests from Bitbucket](bitbucket.md#4-pull-request-checks)).

### Defects in Jira

**Project settings → Defects in Jira** says where failed runs file issues, or that they file none. Admins and Owners
link a Jira Cloud project (site, project key, issue type, the account's email, the name of the secret with its API
token, and labels); the studio checks them with Jira and puts any problem next to its field. **Stop filing in Jira**
unlinks. A run's page then lists its Jira issues under **Jira**: each failing test with its issue, or why it is not
filed yet ([Defects in Jira](jira.md), [ADR 0033](../adr/0033-jira-defects.md)).

### Notifications

**Project settings → Notifications** lists the project's Slack and Microsoft Teams channels and the rules that post
finished runs to them, or says they post nothing. Admins and Owners add a channel (a name, where it is, and the name
of the secret with its webhook or bot token), send it a test message to see it arrives, and add rules: the channel,
when (a run fails, the tests pass again after a failure, or every run) and optionally which environments. Problems,
such as a secret that is not on the server or Slack refusing the test message, show next to the field or button
([Notifications in Slack and Teams](notifications.md), [ADR 0051](../adr/0051-run-notifications.md)).

## Dashboard

A project opens on its **Dashboard**: how its tests have done in the last 7, 30 or 90 days (30 unless you pick
another), worked out from the runs started in that time. Everyone who can see the project sees it.

- **In numbers**: how many runs, how many of the finished ones passed (cancelled runs are left out), how many
  business processes passed on their latest run, and how many are failing now.
- **Failing now**: every test whose latest run did not pass, most recent first, with the first step that failed and
  what it said (for example `body.status: expected to be "Completed", got "Pending"`), when it last passed, and a
  link to the run.
- **Pass rate by business process**: each test is one business process. Grouped by folder, each shows its pass
  rate (one result for each run it was part of), its latest results as a strip of marks, oldest on the left (select
  a mark to open that run), and its latest result. Rates are rounded down, so a test that failed once never shows
  100%.
- **Recent runs**: the eight newest runs, with **All runs** for the rest.

The numbers come from `GET /v1/projects/:projectId/dashboard` ([API guide](api.md#8-download-the-junit-report-and-list-runs)).
When a period has more than 500 runs, the dashboard counts the newest 500 and says so.

## Trends

**Trends** (in the sidebar, and linked from the dashboard) shows how the tests have done over the last 7, 30, 90 or
365 days, in every environment or one (the environment choice shows when there is more than one):

- **In numbers**: how many tests had results, how many results passed (one result per run and data row, skipped
  ones left out), and how many tests are flaky.
- **Pass rate by day**: every test's results each day (UTC) as one line, with the day's passed and total results on
  hover and **Show as a table** for every day. Days with no results are left out.
- **Flaky tests**: tests that passed and failed on the same commit, or, for projects whose runs record no commit
  (a plain tests folder), whose results changed and changed back two or more times. Each says why, its pass rate,
  and its latest results as marks, oldest on the left; select a mark to open that run.
- **Every test**: each test's results, pass rate, median time and the time 95% of its results finished within, with
  its latest results; flaky tests first, then by pass rate, lowest first.

Trends read the runs copied to ClickHouse, which arrive a few seconds after a run finishes. Without ClickHouse the
page says how to set it up (`--profile analytics` and `CW_CLICKHOUSE_HOST` in Compose). The numbers come from
`GET /v1/projects/:projectId/trends` ([trends and flakiness](../architecture/control-plane.md#trends-and-flakiness-built-in-slice-212-adr-0064)).

## Tests

A project's **Tests** page lists the flow files in its tests folder, or in its GitHub repository when it is
linked to one (the page says which, with the branch and commit, and offers **Pull now**), grouped **By folder** (the top folder first)
or **By tag** (a test with two tags is in both groups; tests without tags, and broken ones, come last). Each test
shows its channels, steps, data rows, tags and a status: **Ready**, a number of warnings, or **Broken** with its
errors. Narrow the list with a tag, or search by name, id, file or tag (every word must match). The page address
keeps the choices, so a filtered list can be shared as a link.

Open a test to see it:

- its details: id, file, channels, steps (and how many data rows it runs for), tags and the requirement it covers;
- every problem, each with a link to its line;
- the flow file with line numbers, keys and comments coloured, and each error or warning shown under its line;
- its steps in order (before the test, steps, afterwards), each with its channel and plain-English description,
  linked to the line where it starts.

**New test** starts one in plain English (below). **New from a template** makes one from a ready-made business
process, such as a cash-out or a P2P transfer, with a form for its values: see
[Process templates](templates.md#in-the-studio). **Record a test** records one by using the site (below).

Authors, Admins and Owners change a test with **Edit in plain English** or **Open in the visual builder** (both
below). A broken test is fixed in the visual builder's YAML pane (**Fix it in the visual builder**). Everyone else
can **See it as a diagram**.

For a project linked to GitHub, both editors save as pull requests
([ADR 0031](../adr/0031-studio-saves-as-pull-requests.md)): the first save of a test opens a pull request from your
own branch into the project's branch, and the message links to it on GitHub. Your later saves of that test add
commits to the same pull request, and opening the test again in either editor continues from your version in it
(the line under the save button names it). When the AI Author wrote steps since the last save, the pull request is
labelled `ai-authored` and names the steps and model, so reviewers know what to check. Everyone else, and the
Tests page, runs and schedules, see the project's branch until the pull request is merged and pulled.

## Recording a test

Authors, Admins and Owners can record a web test by using the site instead of writing it. **Record a test** on the
Tests page asks for an environment (one with the site's address, `web.baseUrl`) and a start page, then opens a browser
that the API runs on that site ([ADR 0060](../adr/0060-web-recorder.md)). Nothing needs installing on your machine.

The page shows the browser's picture as it changes. Click the picture to click the page there, and type while it has
focus; Enter, Tab, Escape, Backspace, Delete, the arrow keys, Home, End, Page Up and Page Down work too, and the mouse
wheel scrolls. Each click, entry and choice is listed beside the picture as it is recorded, with the names people see
on the page (`- click: { role: button, name: Save note }`), the same as [`cw record`](web.md#recording-steps). Typed
values that look like secrets, such as passwords, are not kept: the step uses `${secrets.…}` instead.

**Finish and save** asks for a test file. A new file becomes a new test with the recording as its step; an existing
test gets it as its last step, with its comments kept. Saving works like any edit, so for a project linked to GitHub
it goes into your pull request. The test opens next: add checks (`expect`) for what should be true afterwards, then
run it. **Discard the recording** closes the browser without saving. A recording closes by itself after 10 idle
minutes or an hour, and an API runs two at a time.

## Writing tests in plain English

Authors, Admins and Owners write tests without YAML ([ADR 0027](../adr/0027-studio-edits-flow-files.md)):

1. **New test** on the Tests page (or **Edit in plain English** on a test's page) opens the editor.
2. Give the test a name, what it checks and its tags. Its id and file name are suggested from the name (change them
   under **Id and file**).
3. Write each step as a sentence and choose its channel (API, Web, DB, USSD, SMS, Mobile), for example "Dial *123#,
   choose Withdraw cash, enter agent 40211, amount 500 and the customer PIN". Add steps, move them up or down, or
   remove them; steps can also run before the test or afterwards (clean-up).
4. **Ask the Author to write the steps.** The AI Author writes the technical part of each step that is still in plain
   English, one step at a time, through the AI gateway. Choose the environment whose setting, secret and database connection names it may use. Each
   step then shows **Written** (with how sure the Author is, its notes, and what it wrote), **The Author has a
   question**, or why it could not write the step.

   Tick **Explore the real pages** for a web test that visits several pages, such as log in, open a menu, fill a
   form. Before writing each web step, the API runs the earlier steps for real against the chosen environment
   (with its secrets) and shows the Author the page the browser reaches (for the first web step, the environment's
   start page, its web base URL), so element names come from the real page
   ([ADR 0040](../adr/0040-studio-explores-in-the-api.md)). Each written step then shows **Page used:** with that
   page, or why there was none (for example, an earlier step still has a question). The earlier steps run again
   for every step the Author writes, and cleanup steps are not run, so anything they create stays: use a test
   environment. Secret values are masked before the Author sees the page. When the environment has a `mobile:`
   section, mobile steps are explored the same way: the Author is shown the app screen each step starts on, read
   through Appium ([Mobile steps](mobile.md#writing-mobile-steps-with-the-author)).
5. **Answer questions** in the box under the step: the answer is added to the sentence and the Author tries again.
6. **Save test.** Nothing is saved before this. Saving checks the test is valid and refuses to overwrite a change
   someone else made since you opened it (reload to see theirs).

Changing the sentence or channel of a written step sends it back to the Author: its old technical part is removed
when you save, so the test never runs a step that no longer matches its sentence. Relabelling a hand-written step
(one with a `name` but no `intent`) keeps its details. **See the file that will be saved** shows the YAML.

Check what the Author wrote before relying on it, and run the test: a model can write a step that is valid but
checks the wrong thing.

## The visual builder

The visual builder shows a test as a diagram next to its YAML ([ADR 0028](../adr/0028-visual-builder-yaml-source-of-truth.md)).
A change in either shows in the other straight away; nothing is saved until you select **Save changes**.

- **The diagram** has a column for each section: **Before the test**, **Steps** and **Afterwards (always runs)**.
  Each step shows its number, channel, sentence, a one-line summary of its technical part (such as
  `GET ${env.coreApi}/transactions/...`), how many checks it makes, what it saves, and its problems. Lines join the
  steps in the order they run; the dashed line into **Afterwards** is the clean-up, which runs even after a failure.
  Scroll to move down a long test; use the buttons (or ctrl and scroll) to zoom.
- **Change it in the diagram:** drag a step up or down to reorder it, or into another column to move it to that
  section. Select a step to change its sentence (**Apply**), channel, step name or section, move it up or down, or
  remove it (the Delete key also removes the selected step). Type a sentence under the diagram and select **Add the
  step** to add a plain-English step after the selected one (or at the end); the plain-English editor has the Author
  write it. **Undo the last diagram change** steps back through diagram changes.
- **Change it in the YAML:** type in the YAML pane and the diagram follows. Problems are listed under it with their
  line (select **Line n** to go there) and shown on their step. While the YAML cannot be read at all, the diagram
  shows the last version that could and cannot be changed until the text is fixed.
- **Both stay in step:** selecting a step selects its lines in the YAML, and putting the cursor in the YAML selects
  the step it is in.

Changes made in the diagram change only what they are about: comments, blank lines and every other line keep their
exact text. As in the plain-English editor, a new sentence or channel on a written step removes its technical part
so the Author writes it again; change a step's request, query or screens in the YAML. Saving refuses to overwrite a
change someone else made since you opened the test.

## Runs

Runners, Authors, Admins and Owners start runs from the studio:

- On the **Tests** page, **Run all N tests** (or **Run the N tests shown**, when a tag or search narrows the list)
  runs those tests against the environment you choose. With several tests you can choose **Tests at the same time**
  (1 to 16; 1 runs them one after another) and stop at the first failure. Run tests together only when they do not
  share accounts or other test data ([Suites and tags](suites-and-tags.md#running-flows-at-the-same-time)). Broken
  tests are left out until they are fixed.
- On a test's page, **Run this test**.
- Either way, **If an element is missing** chooses what web and mobile steps do when a button, link or field they use has
  changed: **As the environment says** (the default), **Suggest a fix, and fail the step**, **Use the likely
  element, and mark the step healed**, or **Do not look** ([Self-healing](web.md#keeping-a-run-going-heal-use)).

Starting a run opens it. The run page updates live while the run goes on, with no need to reload:

- **Steps**: every step in the order it runs, grouped by test and data row, each with its channel, a mark for passed,
  failed, skipped or running, and how long it took. A step that passed only by using the likely element is marked
  **Healed**, and the chosen step says which target was missing and which element the run used instead. A step that
  failed because an element was missing says which element it most likely is now (**Likely fix**). Either way,
  **Review the proposed fix** opens that fix in the review queue. **Live** shows while updates are coming in.
- **The chosen step** (the first failure opens by itself): its message, each check with what was expected and what
  came back, the values it saved for later steps, and its evidence: requests and responses (JSON laid out to
  read), queries, transcripts, logs and screenshots. Screenshots and transcripts come from evidence storage
  through short-lived links; without storage settings the page says so. A USSD step shows its session as a
  conversation: what was dialled and each reply on one side, each screen on the other, and how the session ended,
  with replies from secrets shown as `••••`. A web or mobile step lists its actions, one per line, each marked passed
  or failed with how long it took, followed by its screenshots (a mobile step takes one after each step unless
  `mobile.screenshots` says otherwise). When the environment records web runs
  (`web.video`, `web.trace`), **Browser recording of this test** follows: the test's video plays on the page, and
  **Download trace** gets its Playwright trace, with how to open it ([ADR 0038](../adr/0038-stored-run-recordings.md)).
  A load test step shows how many requests it sent from how many users, its numbers (requests a second, failures,
  average, p50, p95, p99 and the slowest response), each threshold met or missed with what was measured, and two
  charts over the test in 5-second slices: response times (p50 and p95) and requests a second (all and failed).
  Pointing at a chart shows the values for that slice; **Show as a table** lists every slice
  ([Load tests](load-tests.md#4-read-the-result)).
- **Why it failed**: a few seconds after a failed run finishes, the summary shows each failing test's triage, with no
  need to reload: **Product bug**, **Test needs updating**, **Environment problem** or **Flaky test** (or **Not
  classified**), how sure and whether a rule or the model said so, one sentence, the evidence and a next step. The
  failing step shows the same note ([Triage](../architecture/control-plane.md#triage-of-failed-runs-built-in-slice-125-adr-0048)).
- **The summary**: the result, counts (with how many steps healed), environment, what ran (and the run's choice
  for missing elements, when it made one), who started it, the seed of its generated values and
  how long it took. While the run goes on, Runners and above can **Cancel run** (the running step stops, cleanup
  steps still run, the rest are skipped). When it has finished, **Download JUnit report**, and **Run again with the
  same values**: a new run of the same tests in the same environment, with the same options and seed, so values
  from `${gen.*}` repeat (for example to reproduce a failure). The new run reads the tests and data sets as they
  are now, and links back to the run it repeats.

**Runs** in the sidebar lists a project's runs, newest first. Viewers can open every run and its evidence, but do
not see **Run**, **Cancel run** or **Run again with the same values**; the API refuses them anyway.

The live updates come from the API's event stream (`GET /v1/runs/:runId/events`). The browser never holds the
sign-in token: it follows `/stream/runs/<runId>` on the studio, which passes the stream through with the
signed-in person's token and renews the token when it has expired.

## Proposed fixes

**Proposed fixes** in the sidebar is the review queue for self-healing
([When the page changes](web.md#when-the-page-changes-self-healing)). Each time a run finds the element a missing
target most likely is now, the fix waits here, one card per step, action and new target:

- the change in one line, for example `Action 3 of sign_in: button "Log in" becomes button "Sign in".`, with the
  test file and step;
- the match as a percentage, how many runs found it, and a link to the latest of them;
- **Before**: the element as it was in its last passing run; **After**: the page now, with the likely element
  outlined (web steps only: a mobile fix has no pictures yet, [Mobile steps](mobile.md#when-the-app-changes-self-healing));
- **What matched**: each feature that agreed or differed.

Authors and above **Accept fix** or **Reject** each one. Accepting changes only that target in the test, keeping
your comments and layout, and the next run uses it. A project linked to GitHub shows **Accept as a pull request**:
the change becomes a commit on your branch and a pull request, as a save from the editor does. Rejecting means the
fix is not proposed again for that step, and runs that use the likely element do not use it. If someone changed
that action since the run, accepting says so, nothing is written, and the fix shows as **Stale**: run the test
again for a fix that fits it as it is now. The filters show the fixes waiting for review (the default), accepted,
rejected, stale, or all, with their counts.

## Screenshots

**Screenshots** in the sidebar is the review queue for visual checks, `expect: { screenshot }` in web tests
([Visual checks](web.md#visual-checks)). A check with no baseline yet, or one whose page now looks different, fails
its run, and the screenshot waits here, one card per test, screenshot and browser:

- what happened in one line, for example `Screenshot "checkout" changed: 3.2% of pixels differ.`, with the test
  file, step and browser;
- how many runs saw it, and a link to the latest of them;
- three pictures side by side: **Baseline**, what it should look like; **Now**, what the run saw; and
  **Difference**, the baseline faded with the changed pixels in red.

Authors and above **Approve as the baseline** or **Dismiss** each one. Approving makes the screenshot the baseline,
and the next run compares with it. Dismissing keeps the baseline; a later run that still differs opens the review
again. In a run, a step whose visual check failed says so and links to its review with **Review the screenshot**.
The filters show the screenshots waiting for review (the default), approved, dismissed, or all, with their counts.

## Test data

A project's **Test data** page lists its data sets: rows, columns, how many rows runs hold now, and when each
changed. A flow uses one with `data: { set: agents }` (once per row) or `data: { pool: agents }` (one free row per
run, so two tests never use the same account at once); see [Test data](test-data.md). Authors add one with **New
data set**: a name and the rows pasted as CSV (a header line, then one line per row), YAML or JSON. Write secrets
as `secret:<name>`; the studio refuses values that look like secrets, as the API does.

Open a data set to see its rows and, under **Leased now**, each row a run holds: the row, the run (a link to it)
and the test file, how long it has been held, and whether the lease is held or expired. A held lease is renewed
every minute while its run goes on and released after its cleanup steps. If a run is stuck, an Author can
**Release** its row; another run may take it straight away, even if the stuck run is still using it. Authors also
replace all the rows (shown as CSV to edit) and delete the data set. Viewers and Runners see the same pages
read-only.

## Roles

A person's role is the highest client role of `chainwright-api` they have in Keycloak. Give roles in the Keycloak
admin console (http://localhost:8080, user `admin`): Users, the user, Role mapping, Assign role, filter by clients,
`chainwright-api`.

| Role | Can |
|---|---|
| Viewer | See projects, environments, flows and runs |
| Runner | Also start, cancel and trigger runs |
| Author | Also write and change tests (plain-English editor, visual builder) and test data, release leases, accept or reject proposed fixes, and approve or dismiss screenshots |
| Admin | Also create and change projects, environments, schedules and API tokens |
| Owner | Also delete projects |

The studio shows only the actions the API allows for your role: it asks `GET /v1/me`, whose `can` list comes from
the same table the API enforces. A Viewer sees no Edit button for an environment, and if they open the edit page by
link they are told their role cannot change environments; the API would answer 403 anyway. A person with no
Chainwright role can sign in but is refused by the API with a message saying an admin must give them one.

### Roles per project

A project can give a person a role of its own, which replaces their Keycloak role inside that project only, higher or
lower: a Viewer everywhere else can write tests in one project, or someone who is an Admin elsewhere can only look in
a sensitive one. Open the project's **Settings**, then **People**:

- Everyone who can open the project sees who has a role of their own there, who gave it and when.
- An Admin of the project gives a role under **Give someone a role in this project**: the person's Keycloak username
  (they need not have signed in yet) and the role. The list offers only roles up to your own in the project, and you
  cannot change or remove someone whose role there is above yours.
- **Remove** gives the person back their Keycloak role in the project.

Inside a project, every page shows and hides actions by your role there, and the role next to your name in the side
bar is that role. A person still needs a Keycloak role to sign in; it applies in every project that gives them none.
API tokens keep the role they were made with ([API guide](api.md#13-roles-per-project-for-people), ADR 0067).

## Signing in with your organisation's account

Keycloak can pass the sign-in to your organisation's identity provider (Entra ID, Okta, Google Workspace, ADFS,
another Keycloak), so people use the account they already have (ADR 0070).

1. Register a client for Chainwright at your provider (OpenID Connect), or a service provider (SAML 2.0).
2. Add the provider to the chainwright realm. With OpenID Connect, put the client secret in `CW_IDP_CLIENT_SECRET`
   first; the script reads it from there so it stays out of your shell history:

   ```bash
   npm run keycloak:identity-provider -- --alias acme --name "Acme" \
     --oidc https://login.acme.example/realms/staff --client-id chainwright --role viewer
   # or, for SAML 2.0:
   npm run keycloak:identity-provider -- --alias acme --name "Acme" --saml-metadata https://idp.acme.example/metadata
   ```

   It prints the redirect URI to register with your provider
   (`<keycloak>/realms/chainwright/broker/acme/endpoint`). `--role` gives everyone from the provider that role on
   first sign-in; leave it out to give roles yourself. Run it again to change the provider, or with `--remove acme`
   to take it away. It reads `KEYCLOAK_ADMIN_PASSWORD` and `KEYCLOAK_URL` like `keycloak:dev-users`.
3. Set `CW_STUDIO_SIGN_IN_PROVIDERS=acme=Acme` for the studio (Helm: `studio.signInProviders`). The sign-in page then
   shows **Sign in with Acme**, which goes straight to your provider, and **Sign in with a Chainwright account** for
   local accounts.

On first sign-in Keycloak makes the person a Keycloak account with the username your provider gives, which is the
username projects give roles to and SCIM matches. If a Keycloak account with the same email already exists,
Keycloak asks the person to link the two.

## Settings

| Variable | Meaning |
|---|---|
| `CW_STUDIO_URL` | The studio's address as browsers reach it. Default `http://localhost:3001` |
| `CW_STUDIO_OIDC_ISSUER` | Required. The Keycloak realm as browsers reach it, e.g. `http://localhost:8080/realms/chainwright` |
| `CW_STUDIO_OIDC_INTERNAL_ISSUER` | The same realm as the studio server reaches it (Compose: `http://keycloak:8080/realms/chainwright`). Default: the issuer |
| `CW_STUDIO_OIDC_CLIENT_ID` | The Keycloak client. Default `chainwright-studio` |
| `CW_STUDIO_API_URL` | The API as the studio server reaches it. Default `http://localhost:3000` |
| `CW_STUDIO_SESSION_SECRET` | Required, at least 32 random characters. Encrypts the sign-in cookie; changing it signs everyone out |
| `CW_STUDIO_SIGN_IN_PROVIDERS` | Optional. Identity providers Keycloak brokers, as `alias=Name` separated by commas, for example `acme=Acme Corp`. Each becomes a **Sign in with Name** button that goes straight to that provider ([above](#signing-in-with-your-organisations-account)) |

The API needs `CW_OIDC_ISSUER` (and, in Compose, `CW_OIDC_JWKS_URL`) to accept studio sign-ins; see the
[control plane](../architecture/control-plane.md#single-sign-on-built-in-slice-41).

## How sign-in works

1. **Sign in** sends the browser to Keycloak with a PKCE challenge. The studio remembers the verifier in a
   short-lived encrypted cookie. **Sign in with <Name>** adds `kc_idp_hint`, so Keycloak passes the browser straight
   on to that identity provider and back.
2. Keycloak sends the browser back to `/auth/callback` with a code. The studio server swaps it for tokens.
3. The tokens stay on the server side, in an encrypted, httpOnly cookie that page scripts cannot read. The studio
   server calls the API with the access token, and renews it with the refresh token when it expires (5 minutes in
   the example realm).
4. **Sign out** forgets the cookie and ends the Keycloak session, so the next sign-in asks for the password again.

## Problems

| Message | What to do |
|---|---|
| The studio cannot start because of its configuration | It lists each missing or wrong setting; fix them and restart |
| Keycloak refused the admin password (from `keycloak:dev-users`) | `KEYCLOAK_ADMIN_PASSWORD` must match the value Keycloak first started with; or recreate the keycloak container |
| The sign-in took too long or started in another browser | Sign in again from the same browser within 10 minutes |
| Your account has no Chainwright role | An admin gives you a `chainwright-api` client role in Keycloak |
| This sign-in token was issued by another server | `CW_OIDC_ISSUER` on the API must equal the issuer in tokens (`http://localhost:8080/realms/chainwright` in Compose) |
