# 0040: The studio's Author explores in the API process, one fresh browser per step

- Status: Accepted
- Date: 2026-12-12

## Context

[ADR 0039](0039-author-explorer.md) added the Author explorer to `cw author --explore`: it runs a flow's earlier
steps in one browser session so each web step is written against the page it starts on. The studio's
plain-English editor runs the Author through `POST /v1/projects/:projectId/flows/author`, one step per request, so
each answer comes back within the studio's time limits ([ADR 0027](0027-studio-edits-flow-files.md)). Exploring
needs a browser, the environment's settings and its secret values, in one process. In Docker Compose the API runs
flows through Temporal, so until now only the orchestrator image had a browser.

## Decision

1. **The explorer runs in the API process.** `explore: true` on the author request runs the earlier steps there,
   with the chosen environment's settings and the secret values from the API's secrets folder (`CW_SECRETS_DIR`).
   Only the secrets the environment and the flow name are read, and they never leave the process: the page is
   masked before the model sees it, as in ADR 0039.
2. **The API image runs on Debian (`node:24-bookworm-slim`) with Playwright's headless Chromium**, like the
   orchestrator image, because Playwright's browsers do not run on Alpine. It has no ffmpeg: exploring never
   records. An API without a browser answers 503 with how to add one.
3. **One fresh browser per request.** Each request explores from the first step to the step it writes, then closes
   the browser. Nothing is kept between requests, so the API stays stateless and any API replica can answer. The
   cost is that the earlier steps run again for every step the Author writes, and repeat their side effects; the
   studio says so next to the choice.
4. **The Author role is enough.** Authors can already start runs (the role includes Runner) and save the flows
   they run, so exploring a draft gives them nothing new. Exploring needs an environment (400 without one) and is
   written to the audit log as `flow.explore`, with the file, environment and step.
5. **At most two explorations at a time per API process**; a third gets 429 with a plain message. Each one is a
   browser in the API's memory.
6. **The studio shows the choice and its effect.** **Explore the real pages** sits next to the environment the
   Author uses; the hint says that earlier steps run for real, once per step, and that cleanup steps are not run.
   Each written step shows **Page used:** with the page it was written against, or why it had none.

## Consequences

- The studio's Author writes multi-page web flows against real pages, like the CLI.
- The API image is larger (Chromium and its libraries), and a draft's steps run inside the API's network. That is
  the same reach an Author has by saving a flow and running it with the in-process executor.
- Exploring a flow with side effects repeats them for each step written. Explore against a test environment, or
  ask for one step at a time.

## Alternatives considered

- **Explore in an orchestrator worker through Temporal:** keeps browsers out of the API, but the Author's model
  calls happen between explorer calls. That needs a long-lived session across requests and workers, or the whole
  Author running in the worker. Possible later if API memory becomes a problem.
- **Keep one explorer session per draft across requests:** runs each earlier step once, as the CLI does, but ties
  the draft to one API process and needs expiry and cleanup of open browsers. Not worth it for the first version.
- **Install Alpine's own Chromium package:** keeps the Alpine image, but its version would not match the one
  Playwright expects.
