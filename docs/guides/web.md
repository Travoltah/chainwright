# Web steps

Web steps (`channel: web`) drive a real browser with [Playwright](https://playwright.dev): open pages,
click, type, choose options, check what the page shows and read values for later steps. They let a flow
confirm a process in a back-office portal after it happened over USSD, the API or the database.

```yaml
- id: portal
  name: Confirm the transaction in the agent portal
  channel: web
  actions:
    - goto: /login
    - fill: { target: { label: Username }, value: "${env.portalUser}" }
    - fill: { target: { label: Password }, value: "${secrets.portal_password}" }
    - click: { role: button, name: Log in }
    - fill: { target: { label: Search }, value: "${dial.txnRef}" }
    - expect: { target: { role: cell, name: Completed, within: { role: row, name: "${dial.txnRef}" } }, visible: true }
    - read: { name: amount, target: { testId: txn-amount } }
  assert:
    values.amount: "${amount}"
```

## 1. Set up the browser

Install a browser once per machine (CI does this in `.github/workflows/ci.yml`):

```bash
npx playwright-core install chromium chromium-headless-shell
```

To record videos (`video:` below), also install Playwright's ffmpeg: `npx playwright-core install ffmpeg`.

Or use a browser that is already installed by setting `channel: msedge` (or `chrome`) in the environment file.

## 2. Configure it in the environment file

```yaml
web:
  baseUrl: https://portal.staging.example.com   # relative goto paths (/login) resolve against this
  browser: chromium          # chromium (default), firefox or webkit
  channel: msedge            # optional: use installed Edge or Chrome instead
  headless: true             # false shows the browser; or pass --headed
  viewport: { width: 1280, height: 800 }
  actionTimeout: 10s         # how long each action waits for its element (never longer than the step timeout)
  slowMo: 0                  # pause between operations in ms, useful with --headed
  ignoreHttpsErrors: false   # true for test sites with self-signed certificates
  locale: en-KE              # optional browser language
  screenshots: every-step    # every-step (default), on-failure or off
  video: off                 # off (default), on-failure or on: a video of each run's browser
  trace: off                 # off (default), on-failure or on: a Playwright trace of each run's browser
  heal: suggest              # suggest (default), use or off: what a run does when an element is missing (runs through the API)
  figmaApiUrl: https://api.figma.com   # optional: another Figma API root for checks against a design (proxies, tests)
```

Every setting is optional. Unknown settings are rejected, so typos are caught.

## 3. Find elements the way a person would

A **target** says which element an action uses. Prefer the forms near the top: they follow what people see,
so they survive redesigns better, and they are what self-healing (planned, [ADR 0048](../adr/0048-self-healing-and-triage.md))
builds on: a healed step is always given a target in one of these forms, never CSS.

| Target | Finds | Example |
|---|---|---|
| `{ role, name }` | An element by its role and accessible name | `{ role: button, name: Log in }` |
| `{ label }` | A form field by its label | `{ label: Username }` |
| `{ text }` | An element by its visible text | `{ text: Transaction successful }` |
| `{ placeholder }` | A field by its placeholder | `{ placeholder: Search }` |
| `{ testId }` | `data-testid="…"` | `{ testId: txn-amount }` |
| `{ title }`, `{ alt }` | By `title` attribute, or an image by its alt text | `{ alt: Company logo }` |
| `{ css }` | A CSS selector (fallback) | `{ css: "table.txns tr:first-child" }` |
| text | A Playwright selector string | `"text=Completed"` |

Extras on any target:

- `exact: true`: match the name or text exactly (default: case-insensitive substring).
- `nth: 0`: pick one of several matches, counting from 0.
- `within: <target>`: look only inside another element, e.g. the row for a reference:
  `{ role: cell, name: Completed, within: { role: row, name: TX9F2K } }`.

Common roles: `button`, `link`, `textbox`, `checkbox`, `radio`, `combobox`, `heading`, `row`, `cell`,
`dialog`, `alert`, `tab`, `menuitem`, `paragraph`.

If a target matches more than one element when only one is expected, the step stops with
`... matches 3 elements. Add nth: 0 or within: to pick one`, rather than guessing.

### Recording steps

Rather than writing actions by hand, record them ([CLI guide](cli.md#cw-record-file-options)):

```bash
cw record flows/todo.flow.yaml --url https://demo.playwright.dev/todomvc
```

A browser opens; use the site, then close the window. The step is written with the targets above, chosen so each
finds only the element you used:

```yaml
    actions:
      - goto: https://demo.playwright.dev/todomvc
      - fill: { target: { placeholder: "What needs to be done?" }, value: Buy milk }
      - press: { key: Enter, target: { placeholder: "What needs to be done?" } }
      - check: { role: checkbox, nth: 1 }
      - click: { role: link, name: Completed }
```

- A field is found by its label, else its placeholder; buttons, links and boxes by role and name. When a name is
  shared, the recorder adds `exact: true`, then `nth`. An element with no name at all, like the tick box of a to-do
  above, gets its position (`nth`): give it a label or a `data-testid` in the page for a target that lasts.
- Typing in a field becomes one `fill` with the final text; the click that put the cursor there is left out.
- Values typed into password fields, fields named like a PIN, password, token or API key, and values shaped like keys
  are never written: the step uses `${secrets.password}` (named from the field's label) instead.
- The recorder writes actions only. Add `expect` checks for what should be true, then run it with `cw run`.

The API can record too, in a browser it runs on an environment's site, for the studio: start a recording, follow its
pictures and recorded actions as server-sent events, send clicks and typing, and finish to get the flow file with the
step ([control plane](../architecture/control-plane.md)). Only Chromium, two at a time per API, and only on the
environment's `web.baseUrl` site. The studio's **Record a test** page uses it
([studio guide](studio.md#recording-a-test)).

## 4. Actions

Each action is a map with exactly one key.

| Action | Does |
|---|---|
| `goto: /login` | Opens a page; relative paths use `web.baseUrl`, full URLs work too |
| `click: <target>` | Clicks |
| `fill: { target, value }` | Clears a field and types the value |
| `select: { target, option }` | Chooses an option in a drop-down, by its label or value |
| `check: <target>` / `uncheck: <target>` | Ticks or unticks a checkbox or radio |
| `press: Enter` or `press: { key, target }` | Presses a key (Enter, Tab, Escape, ArrowDown, Control+A …) |
| `waitFor: <target>` or `waitFor: { target, state }` | Waits until the element is `visible` (default), `hidden`, `attached` or `detached` |
| `expect: { target, … }` | Checks the page; see below |
| `expect: { screenshot: name, … }` | Compares the page with a baseline screenshot; see [Visual checks](#visual-checks) |
| `read: { name, target, attribute? }` | Saves the element's text (or an attribute such as `href`) as `values.<name>` |
| `screenshot: label` | Adds a screenshot to the evidence |

`expect` waits up to `actionTimeout` for the page to match, then fails the step if it does not:

| Field | Passes when |
|---|---|
| `text: Completed` | The element's text is exactly this (spaces are normalised) |
| `contains: Completed` | The element's text contains this |
| `visible: true` / `false` | The element is visible / hidden |
| `value: "500"` | A form field holds this value |
| `count: 2` | This many elements match |

Several fields can be combined in one `expect`.

## Visual checks

`expect: { screenshot: checkout }` compares what the page looks like with a **baseline**, a screenshot saved
earlier and kept next to the flow ([ADR 0056](../adr/0056-visual-checks.md)):

```yaml
  - id: review
    name: The checkout page looks right
    channel: web
    actions:
      - goto: /checkout
      - expect: { screenshot: checkout, mask: [{ css: "#clock" }, { testId: ad }] }
      - expect: { screenshot: pay-button, target: { role: button, name: Pay now }, tolerance: 0.01 }
```

| Field | Meaning |
|---|---|
| `screenshot` | The name, letters, digits, `-` and `_` (it can use `${...}`, such as `receipt-${data.id}`) |
| `target` | Optional: only this element; without it, what the browser window shows |
| `fullPage` | Optional, without `target`: the whole page, scrolled, instead of the window |
| `mask` | Optional: one target or a list; those areas are painted over in pink in both the baseline and the screenshot, so a clock, an ad or a reference number does not count |
| `tolerance` | Optional: the share of pixels that may differ, from 0 to 1 (`0.01` is 1%); default 0. Tiny colour differences from smoothing never count |

**Making the baselines.** The first run has no baseline, so the check fails with the new screenshot as evidence.
When it looks right, save it:

```bash
cw run flows/checkout.flow.yaml --update-screenshots
```

The baseline goes in `screenshots/<flow id>/<name>-<browser>.png` next to the flow file, for example
`flows/screenshots/payments.checkout/checkout-chromium.png`. Commit it with the flow: reviewing it in the pull request
is how a new look is approved. Each browser has its own baselines, because each draws text a little differently;
for the same reason, make baselines on the kind of machine the tests run on (the same Docker image as CI, say).

**When the page changes.** The check takes screenshots until one matches, or until the page stops changing, at most
`actionTimeout`. If it still differs, the step **fails** with three pictures: the screenshot, the baseline and a
**difference image**, the baseline faded with the changed pixels in red:
`Screenshot "checkout" differs from its baseline: 3.2% of pixels changed (8124), 0% allowed`. If the change is
intended, run with `--update-screenshots` again: it writes only checks that differ or have none.

**Runs through the API and the studio** ([ADR 0057](../adr/0057-screenshot-reviews.md)) compare with the project's
**approved** baselines instead, kept by the server. A check with no approved baseline, or one that differs, fails and
opens a **screenshot review** with the screenshot, the baseline and the difference, one per flow, screenshot and
browser; later runs that fail the same way update it. Approving the review makes its screenshot the baseline, and the
next run passes. In the studio, **Screenshots** in the project's sidebar shows them
([Studio guide](studio.md#screenshots)), and the failed step in a run links to its review. With the API:

```bash
curl -s $API/v1/projects/payments/screenshot-reviews -H "$AUTH"                 # open reviews, with the pictures
curl -s -X POST $API/v1/projects/payments/screenshot-reviews/<id>/approve -H "$AUTH"
```

Approving needs the Author role and is in the audit log (`screenshot.approve`); `.../dismiss` closes a review and
keeps the baseline. Baseline files committed next to the flow are for `cw run`; the server does not read them.

### Comparing with the design in Figma

Give the check a Figma frame and it compares the page with the **design** instead of a saved baseline
([ADR 0059](../adr/0059-figma-visual-checks.md)):

```yaml
      - expect:
          screenshot: summary-card
          target: { testId: summary-card }
          figma:
            frame: https://www.figma.com/design/AbCd1234/Checkout?node-id=12-34
            token: ${secrets.figma_token}
          tolerance: 0.02
```

| Field | Meaning |
|---|---|
| `figma.frame` | The link to one frame: in Figma, right-click the frame and choose **Copy link to selection**. It can use `${...}`, such as `${env.summaryFrame}` |
| `figma.token` | The secret holding a Figma personal access token with **File content: read** access, always as `${secrets.name}`; validation rejects a token written in the flow |

Each run asks Figma to render the frame at 1x and compares the screenshot with it, the same way as with a baseline:
a page that matches passes, and one that differs fails with the screenshot, the design (`Design: summary-card
(Figma frame 12:34)`) and a difference image. Nothing is saved, `--update-screenshots` leaves these checks alone,
and runs through the API open no screenshot review: when the page and the design disagree, one of them changes.

- **Sizes must match.** The frame's size in Figma is the picture's size. Check a `target` the size of the frame, or
  set `web.viewport` to the frame's size for a whole screen. A different size fails and says both sizes.
- **Text rarely matches exactly**, because the browser and Figma draw fonts differently. Use a `tolerance` of a few
  per cent, or `mask` text that changes, and compare colours, spacing and layout.
- The token is read like other secrets (`CW_SECRET_FIGMA_TOKEN` for `cw run`, the project's secrets for runs through
  the API) and goes only to Figma. `web.figmaApiUrl` points at another Figma API root, for a proxy or tests.

## 5. Use the result

A web step's output, for `extract` and `assert`:

| Field | Meaning |
|---|---|
| `url` | The page address after the last action |
| `title` | The page title |
| `values` | Everything saved with `read`, e.g. `values.amount` |

Regex extraction reads the page's visible text: `extract: { ref: "regex:Ref (\\w+)" }`.

## How browser sessions work

- One browser is started the first time a web step runs, and shared by the whole run or suite.
- **Each flow run gets its own session** (cookies, storage and one page). Steps in the same run share it,
  so you log in once and later steps stay logged in. Each data row and each flow in a suite starts fresh.
- The session closes after the run's teardown. If a web step times out, its session is closed and later web
  steps (such as cleanup) open a new one.

## Results and evidence

- **Failed**: an `expect` did not match, e.g.
  `Expected link in row "TX9E71" to show "Completed", but it shows "Pending"`.
- **Error**: the step could not do what it was told, with the reason:
  - `Could not find button "Export" within 10 s`: no such element.
  - `Found button "Save", but it was not ready to use (hidden, disabled or still moving)`.
  - `button "Log in" was used, but the page it opened did not finish loading`.
- Every web step records a **transcript** of its actions with timings, and screenshots: one after the step and
  one at a failure (see `screenshots`). Save them as files with `cw run ... --evidence reports/evidence`.

## When the page changes: self-healing

Runs started from the studio, the API, a schedule or a pull request check remember each element a passing web step
used: its role and name, text, label, a few attributes, where it sits on the page and a small picture of it (an
**element fingerprint**, [ADR 0048](../adr/0048-self-healing-and-triage.md)).

When a later run cannot find that element (say the button "Log in" became "Sign in"), it compares every button,
link or field on the page with the fingerprint, and names a clear winner in the step's message:

```text
Action 3 (click button "Log in"): Could not find button "Log in" within 10 s. It is probably button "Sign in" now
(match 0.84); the proposed fix is kept with this run
```

- Only a clear winner is named: a match of at least 0.80 that is at least 0.10 ahead of the next element. A field
  never stands in for a button. The proposed target is a readable one, such as `{ role: button, name: Sign in }`,
  that finds only that element on the page, never CSS.
- The step still ends in error and the run fails: with `heal: suggest` (the default) nothing is changed, and the flow
  file stays as it is. The run keeps the proposed fix, what matched (same form, same place, a similar name), the three
  best matches, and a screenshot with the element outlined. `GET /v1/runs/:runId` returns them as the step's `heal`.
- Matching uses rules: names, text, labels, containers, attributes and position. A small rename ("Log in" to
  "Sign in") in the same form is found. A button whose name changed completely ("Log in" to "Continue") is found
  only if it keeps its test id, `id` or `name` attribute, or if the LLM gateway has an embedding model: then the
  names of the 20 best matches are also compared by meaning, so "Continue" in the same form counts as a close name.
  Meaning never rescues an element in another form or of another kind. To turn it on, add an `embed:` section to
  the gateway file ([Embeddings](../operations/llm-gateway.md#embeddings)) and give the API and the orchestrator
  `CW_GATEWAY_URL` and `CW_GATEWAY_TOKEN` (Compose does). The names go through the gateway's redaction, budgets and
  audit log. `heal: off` in the environment's `web:` section turns healing off.
- Each fix a run finds is also kept with the project as a **proposed fix**, one per step, action and new target:
  later runs that find it again count it (`seen`) instead of adding another. `GET /v1/projects/:project/heal-proposals`
  lists them with the old and new target, the score, what matched, and the element as it was. Rejecting one
  (`POST .../heal-proposals/:id/reject`, Authors and up) is remembered: that fix is not proposed again for that step,
  and `heal: use` does not use it. Accepting one (`POST .../heal-proposals/:id/accept`, Authors and up) changes only
  that target in the flow file, keeping your comments and layout; a project linked to GitHub gets the change as a
  pull request instead. If someone changed that action since the run, the fix is marked stale and nothing is
  written: run the flow again for a fix that fits the file as it is now. In the studio, **Proposed fixes** shows each
  one with its before and after pictures, to accept or reject ([Proposed fixes](studio.md#proposed-fixes)).
- A run that kept no fingerprint for the step (`cw run`, or a step that has never passed) does not look.

### Keeping a run going: `heal: use`

With `heal: use` (in the environment's `web:` section, or as the run option: `"heal": "use"` when starting a run or
saving a schedule through the API, `heal` in the MCP server's `start_run`, or **Use the likely element** in the
studio's run form; the run option wins over the environment), a run does not stop at a clear winner: it tries the action on that element, and if that
works the step **passes, marked healed**.

- The rest of that flow run uses the new target wherever a step names the old one, in later steps and retries,
  without looking again. Each data row is its own flow run and heals on its own.
- A healed step counts as passed for the run's status. The run's `summary.steps.healed` counts healed steps, each
  step's `heal` has `used: true` (and `carried: true` on later steps that reused the target), its browser actions
  say `(healed from button "Log in", match 0.84)`, and the JUnit report gives the test case a `healed` property and
  a line in `system-out`, so CI shows that it passed only through a heal.
- Nothing carries over to the next run, and the flow file does not change: the next run without `use` fails again
  until the fix is made. The healed element does not replace the stored fingerprint either, because nobody has
  reviewed it yet.
- If trying the action on the likely element fails too, the step ends in error, saying so.
- `"heal": "off"` or `"suggest"` when starting a run overrides an environment that says `use`.
### What a fingerprint holds

The element's role and accessible name, tag, visible text, a few attributes (`id`, `name`, `type`, `data-testid`,
`placeholder`, `aria-label`, `title`, `alt`, the path of a link), its field label and the nearest heading, the form,
table or dialog it is in, where it is on the page, and a small picture. Only `click`, `fill`, `select`, `check`,
`uncheck`, `press` and `read` are remembered: `expect` and `waitFor` are what a test checks, so they are never
healed. Typed values, including secrets, are never part of a fingerprint, and other text is masked like the rest of
the run. Each passing run replaces the previous fingerprints, which are kept with the project in the control-plane
database. `cw run` does not record them.

## Videos and traces

With `video:` or `trace:` set, each run (each flow, or each data row) records its browser session from its first
web step to its end ([ADR 0037](../adr/0037-browser-video-and-trace.md)):

| Setting | Records | Keeps |
|---|---|---|
| `off` (default) | Nothing | Nothing |
| `on-failure` | Every run | Runs that did not pass |
| `on` | Every run | Every run |

`cw run --video on-failure --trace on-failure` overrides the environment file for one run. With `--evidence`, each
run's folder gets `run-1-browser-video.webm` and `run-2-playwright-trace.zip`; open a trace with

```bash
npx playwright-core show-trace reports/evidence/portal-login/run-2-playwright-trace.zip
```

to step through every action with the page, network requests and console as they were. If a step times out, the
run's later web steps start a new browser session, so there can be two of each ("Browser video 1", "2").

Recording makes runs a little slower; `on-failure` records every run to keep the ones that fail.

Runs started from the studio, the API, a schedule or a pull request check keep their recordings in evidence storage
([ADR 0038](../adr/0038-stored-run-recordings.md)). On the studio's run page, choose any step of the test: the video
plays under the step, and **Download trace** gets the trace, which you can open at
[trace.playwright.dev](https://trace.playwright.dev) (the file stays in your browser) or with `npx playwright-core
show-trace`. The API returns them as `recordings` in `GET /v1/runs/:runId`. Without evidence storage
(`CW_ARTIFACTS_ENDPOINT`), recordings are not kept and the run page says so.

## Secrets and screenshots

Type passwords and PINs with `${secrets.name}`; they are masked as `••••` in transcripts and messages.
Validation warns when a literal value is typed into a field labelled password, PIN, secret or token.
Screenshots are images and cannot be masked: browsers hide password fields, but anything else on screen is
visible in them. Videos are the same. **Traces hold every value typed, including secrets**, because Playwright
records each action's input. Use test accounts and test data, and keep evidence folders where your test reports are
protected. Recordings kept by the API can be downloaded by anyone who can read the run.
