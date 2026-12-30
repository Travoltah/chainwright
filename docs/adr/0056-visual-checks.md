# 0056: Visual checks compare a screenshot with a baseline kept next to the flow

- Status: Accepted
- Date: 2026-12-29

## Context

Text checks miss what a page looks like: a button in the wrong colour, a layout that breaks, an image that does not
load. Build plan 16.1 adds visual checks: `expect: { screenshot: name }` in a web step compares the page with a
stored baseline, with a tolerance and masked areas, and shows the difference. Baselines need a home, a way to be
made, and a way to be approved. Playwright's own screenshot assertions live in `@playwright/test`, which the engine
does not use; it drives `playwright-core`.

## Decision

- **The action is an `expect`** with a `screenshot` name instead of text checks, and optional `target` (one
  element), `fullPage`, `mask` (targets painted over in one colour in both pictures) and `tolerance` (the share of
  pixels that may differ, default 0). A pixel counts as changed when a colour channel moves by more than 24 of 255, so
  smoothing noise never fails a check.
- **Comparison in the engine**, with a small PNG reader and writer on `node:zlib` (8-bit, not interlaced, which is
  what browsers write) and a pixel comparison that draws a difference image: the baseline faded, changed pixels red.
  No new dependency.
- **Waiting.** The check takes screenshots until one matches, two in a row are the same (the page has settled and
  will not come to match), or the action timeout is up. Animations are stopped and the caret hidden.
- **Baselines are files next to the flow**: `<flow folder>/screenshots/<flow id>/<name>-<browser>.png`, one set per
  browser because each renders text differently. `cw run --update-screenshots` writes the checks that differ or have
  none, and they are committed with the flow: the pull request review approves a new look, as for any change.
- **A store interface** (`Baselines` in `RunOptions`, `ctx.baselines` for the adapter) keeps the engine free of where
  baselines live. `cw run` uses the files; the API adds approved baselines and reviews (slice 16.1b, ADR 0057). A run with
  no store ends the step in error rather than passing it unchecked.
- **Evidence**: a failed check carries the screenshot, the baseline and the difference image as screenshot evidence,
  so the studio, `--evidence` and JUnit show them without changes.

## Consequences

- Teams can check a page's look with one line, and review a new look as a picture in a pull request.
- Baselines depend on the machine that made them (fonts, browser version). Making them in the same Docker image as
  CI avoids false failures; the guide says so.
- Runs through the API cannot compare screenshots until 16.1b gives them a store and an approval in the studio.

## Alternatives considered

- **pixelmatch and pngjs:** well known, but two dependencies for what is about 200 lines here; their anti-aliasing
  detection is better, and could be added later behind the same `compareImages`.
- **Comparing in the browser** (canvas): no PNG code in Node, but it needs a page, and could not run in unit tests or
  outside a browser session.
- **Baselines in the database from the start:** `cw run` works without a server, and files in Git are reviewed and
  versioned with the flow at no cost.
