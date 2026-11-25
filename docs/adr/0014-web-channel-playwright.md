# 0014: Web channel on Playwright, with people-style targets and one session per run

- Status: Accepted
- Date: 2026-11-25

## Context

Flows must confirm results in web portals. The platform will later compile plain-English intents into web
actions and heal them when pages change, so the action format must be explicit, stable and close to how
people describe elements.

## Decision

- Drive browsers with `playwright-core` (Chromium, Firefox, WebKit, or installed Chrome/Edge via `channel`).
  Browsers are installed separately, so the engine does not download one on `npm install`.
- Web steps hold a list of single-key actions (`goto`, `click`, `fill`, `select`, `check`, `press`, `waitFor`,
  `expect`, `read`, `screenshot`), parsed by hand for precise validation messages.
- Targets prefer accessible locators (role and name, label, text, placeholder, test id), with CSS and raw
  selectors as fallbacks; ambiguous matches stop the step instead of guessing.
- One browser per adapter; one session (context and page) per flow run, keyed by a run id and closed by a
  new `endRun` adapter hook after teardown. Data rows and suite flows never share a session.
- Page checks that do not match make the step `failed`; actions that cannot be performed make it `error`, and
  the message says whether the element was missing, not ready, or its page did not load. Adapters may throw
  `StepError` to attach evidence (screenshots) to failed steps.
- Screenshots are not masked (they are images); everything else is.

## Consequences

- Flows read like a description of the page, and the same structure is what the AI author will produce.
- The "missing / not ready / navigation" distinction gives self-healing a clear signal for when to act.
- CI must install a browser (`npx playwright-core install --with-deps chromium chromium-headless-shell`).
- Screenshots can show sensitive data on screen; teams must use test accounts.

## Alternatives considered

- **Selenium WebDriver:** slower and less reliable waiting; Playwright's locators and auto-waiting fit better.
- **Raw Playwright scripts in flows:** powerful but excludes non-coders and cannot be healed or compiled reliably.
- **One session per suite:** faster logins, but state leaks between flows and rows.
