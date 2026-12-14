# 0039: The Author explorer runs a flow's earlier steps to ground each web step in its real page

- Status: Accepted
- Date: 2026-12-11

## Context

The AI Author writes a web step best when it can see the page the step works on ([ADR 0015](0015-ai-author.md)).
`cw author --page` gives it one page, so in a flow that logs in, opens a menu and fills a form, only the first
page is real; later steps get guessed element names and low confidence. ADR 0015 left "an explorer that replays
earlier steps" for later. Build plan slice 6.8 adds it.

Constraints:

- The page a step starts on depends on every step before it, including values they save (a reference from an API
  step, a row of test data).
- The Author fills in steps in run order, so step 3 may only become runnable after the Author has written step 2.
- Running steps touches the system under test.
- Page text can show secrets, for example a password sent in a form's address.

## Decision

1. **Replay with the engine, not a free-running agent.** `FlowExplorer` (engine) runs the flow with
   `runNextStep`, the same code as a real run, in one browser session, and reads the page with
   `WebAdapter.currentPage(runId)`. The Author asks it for the page before each web step it compiles, in run order;
   the explorer runs only the steps it has not run yet, so every earlier step runs once, with the version the
   Author just wrote.
2. **Every earlier step runs, whatever its channel**, so values the web step needs exist. With a dataset, the
   explorer uses the first row.
3. **It stops for good at the first step that has no channel details or does not pass**, and says which. Later web
   steps fall back to the `--page` snapshot, or to none, and each result says which page it was written against
   (`StepAuthorResult.grounding`).
4. **Secrets are masked** in the page's address, title and snapshot before the model sees them, in plain and
   URL-encoded forms. Exploring never records videos or traces.
5. **Opt-in and visible.** `cw author --explore` turns it on and says that steps run for real against the
   environment. Cleanup steps are not run.
6. **A seam in the Author.** `authorFlow` takes any `PageExplorer` (`pageBefore(flow, stepId)`), so the Author
   package does not depend on the engine and tests use a scripted one. The studio and the API use the same
   explorer ([ADR 0040](0040-studio-explores-in-the-api.md)).

## Consequences

- Multi-page web flows are written against every page they visit, with the confidence that comes with it.
- Exploring creates whatever the earlier steps create (orders, users, transfers) in the environment. The guide
  says to explore against a test environment.
- A step that cannot run yet (needs information, failed to compile, or fails) ends exploring for the steps after
  it, which is visible in the output.
- Later change (slice 7.1b): when no earlier step opened a page, the explorer shows the start page, `web.baseUrl`,
  unless a page was given with `--page`. The studio has no `--page`, and in the end-to-end demo the first web step's
  guessed button name ("Login" for "Log in") made it fail.

## Alternatives considered

- **A free-running agent with browser tools** (click around until it finds the page): finds pages without
  earlier steps, but is harder to control, test and cost-bound, and does not follow the flow's own path.
- **Replaying from the start for every web step:** simpler, but runs early steps many times and repeats their side
  effects.
- **Running cleanup steps after exploring:** cleanup steps are often not compiled yet while authoring, and running
  them half-way could remove data later runs need; left to a later slice if people ask for it.
