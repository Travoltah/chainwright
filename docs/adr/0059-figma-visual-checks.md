# 0059: Visual checks can compare with a Figma frame, rendered on each run

- Status: Accepted
- Date: 2026-12-30

## Context

Visual checks (ADR 0056) compare a page with a baseline screenshot that a person approved (ADR 0057). That catches
change, not mistakes: the first baseline is whatever the page looked like. Teams that design in Figma want to know
whether the page looks like its design. Build plan slice 16.3 asks for a check against a Figma frame instead of a
stored baseline.

Figma's images API (`GET /v1/images/:key?ids=<node>&format=png&scale=1`) renders a node and returns a short-lived
address for the PNG. It needs a token with read access to the file, and it is rate-limited.

## Decision

- A visual check takes `figma: { frame, token }`. `frame` is a link to one frame (a link to the whole file is an
  error); `token` must be a secret reference such as `${secrets.figma_token}`, checked by validation so that a token
  is never written in a flow. At run time both are filled in like any other value, and the token is masked in
  results like any other secret.
- Each run renders the frame at 1x and downloads it (`fetchFigmaFrame` in the engine), then compares as for a
  baseline: the same polling, tolerance, masks and difference image. The picture is not stored.
- Nothing is approved: `--update-screenshots` does not apply, and a failure sets no `StepResult.visual`, so runs
  through the API open no screenshot review. When the page and the design disagree, the page or the design is fixed.
- Sizes must match: the frame's size is the picture's size, so the check targets an element the size of the frame or
  sets `web.viewport` to it. A different size fails and names both sizes.
- `web.figmaApiUrl` changes the API root, for proxies and tests.

## Consequences

- A page can be checked against its design from the first run, with no baseline to approve.
- Fonts are drawn differently by browsers and by Figma, so text rarely matches pixel for pixel; the guide advises a
  tolerance of a few per cent or masks over text. The check is best for colour, spacing and layout.
- Each check is two requests to Figma per run; large suites can meet Figma's rate limits. A cache per run or per
  frame version could come later.
- Runs need network access to Figma and its image host.

## Alternatives considered

- **Importing the frame once as an approved baseline.** Simpler at run time, but the design and the baseline drift
  apart when the design changes, which is what the check is for.
- **Opening a review when the page differs from the design.** Approving would have nowhere to go: the design, not a
  stored picture, is the reference.
- **Scaling the screenshot to the frame's size.** Hides layout problems and blurs pixels; asking for the same size is
  clearer.
