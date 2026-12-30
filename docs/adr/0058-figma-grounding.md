# 0058: The Author reads Figma prototypes as an outline of screens

- Status: Accepted
- Date: 2026-12-30

## Context

Testers often write a test while the page is still a design. Without a page, the Author guesses element names and
says so with a low confidence. The design in Figma already names the screens, the texts people read, the buttons
and fields, and where each button goes. Build plan slice 16.2 asks the Author to use it.

Figma's REST API returns a file as a tree of nodes: pages (canvases), top-level frames (the screens), and layers
with text, component instances and prototype links (`interactions`, or the older `transitionNodeID`). A real file is
often megabytes of geometry, styles and effects that say nothing about what a person reads or clicks.

## Decision

- `readFigmaDesign` in `@chainwright/author` fetches `GET /v1/files/:key` with a personal access token in the
  `X-Figma-Token` header, and `describeDesign` turns the file into a short outline for the prompt:
  - the page that holds the linked frame, else the page with a prototype starting point, else the first page with
    frames;
  - its screens in the order a person reaches them, from the linked frame or the starting point along the links,
    then the rest (at most 30, and 60,000 characters);
  - for each screen, its visible texts, its component instances (by component name, such as `Text field`, with the
    layer's name), and each linked layer with its label (its own text) and where it goes, opens or returns.
  Hidden layers, geometry and styles are left out.
- The outline is a new kind of grounding, `design`, shown to web and mobile steps inside a `<design>` tag. The
  system prompt treats it as data, like page snapshots. Without a page snapshot, the Author is told the page may not
  exist yet, to use the design's texts as accessible names, and to keep confidence below 0.8 (0.6 with nothing at
  all). With both, the real page wins.
- `cw author --figma <link>` takes a Figma link (design, file or prototype; `node-id` picks the starting frame) or a
  bare file key. The token is the secret `figma_token`, read from `CW_SECRET_FIGMA_TOKEN` as other CLI secrets are,
  so it is never a command-line argument or written to a file. `CW_FIGMA_API_URL` points at another API root (tests,
  proxies).

## Consequences

- Tests can be written against a design before the page is built; running them still needs the page.
- Names in a design are not always the accessible names the page ends up with. The lower confidence and the
  "review it" comment say so; exploring the real page later, or self-healing (ADR 0048), corrects them.
- The whole file is fetched once per `cw author` run, which is one request against Figma's rate limits. A very large
  file is slow to download; linking to a frame does not reduce the download, only what is shown.
- Only the CLI has `--figma` for now. The studio and the API's author drafts need a project secret and a field for
  the link; that is listed under "Found along the way" in the build plan.

## Alternatives considered

- **Sending the raw JSON to the model.** Too large, mostly geometry, and costly; the outline keeps what a test
  needs.
- **Figma's image export with a vision model.** Pictures lose the names and links that make good targets, and cost
  more per screen.
- **Figma's Dev Mode MCP server.** It needs the desktop app running and a paid seat; the REST API works anywhere
  with a token.
- **`GET /v1/files/:key/nodes?ids=` for just the linked frame.** Smaller, but loses the screens its links go to.
