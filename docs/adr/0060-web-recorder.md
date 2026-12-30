# 0060: The web recorder works out people-style targets in the page, as each event happens

- Status: Accepted
- Date: 2026-12-30

## Context

Writing web steps by hand means finding each element's label or role and name. Build plan slice 17.1 asks for
`cw record`: a browser that records clicks, typing and navigation as web steps with people-style targets (role and
name, not CSS), and that never writes typed secrets.

Playwright's own code generator is not part of `playwright-core`'s public API, writes its own locator syntax, and
uses CSS or test ids where ours prefers labels. A target must also be worked out while the element still exists: a
click often removes or replaces what was clicked (a to-do's checkbox re-renders, a link navigates).

## Decision

- A script added to every page of the browser context listens in the capture phase, before the page's own handlers,
  for trusted clicks, `input`, `change`, and Enter and Escape. For each event it works out the target in the page,
  synchronously, and sends it to Node through an exposed binding.
- Targets use the forms people write, in this order: for fields, the label, then the placeholder; then role and
  accessible name; the same with `exact: true`; `data-testid`; the role with `nth`; text; and a CSS path only when
  nothing else exists. Each is kept only if it finds just that element under the engine's matching (names as
  case-insensitive substrings, hidden elements left out). Long names are cut at a word, which still matches.
- Clicks that only focus a field, and clicks on labels or boxes that change a control, are left out: the `fill`,
  `check` or `select` that follows says what happened. Typing in one field becomes one `fill` with the final text.
  Scripted events are ignored, except a dropdown's `change`, which some browsers and drivers send as scripted.
- A value is a secret when it is typed into a password field, a field whose label, name, id or placeholder reads like
  a password, PIN, token, API key, one-time code or card code, a field with such an `autocomplete`, or when it has the
  shape of a known key. It becomes `${secrets.<name>}`, named from the field's label, and the value is dropped.
- `cw record` writes a new flow, or adds a step at the end of `steps:` in an existing one by inserting text, so the
  rest of the file, comments included, is unchanged. The result is validated before it is written. It records
  actions only; people add `expect` checks.
- The recording starts with `goto` the start page; later page changes come from the recorded actions, so they are
  not recorded as `goto`.

### Recording through the API (slice 17.2)

- The studio records in a headless browser that the API runs (`RecordingSession`), so nobody needs Chromium or the
  CLI on their machine. Pictures stream as server-sent events (Chromium's screencast sends a JPEG when the page
  changes); clicks by position, typed text, a short list of keys and scrolling come back as requests. Playwright's
  mouse and keyboard make trusted events, so the same in-page recorder works unchanged.
- The browser is inside the API's network, so a recording starts only on the environment's `web.baseUrl` site, only
  for Authors, and is in the audit log. Sessions are kept in memory: two per process, closed after 10 idle minutes or
  an hour, and only their starter can use them. Only Chromium has a screencast, so other browsers are refused.
- Finishing writes nothing: it returns the file with the step and the hash it was based on, and the studio saves it
  through `PUT .../flows/source`, so conflict checks, the audit log and pull requests for linked projects apply as
  for any edit.

### Recording in the studio (slice 17.2b)

- The Record page shows the pictures in an `<img>` and turns a click on it into page coordinates by scaling against
  the picture's size, so the shown size does not matter. Keys pressed while the picture has focus are sent as typed
  text or one of the allowed keys; typing is batched a moment so a word is one request, and inputs go in order.
- The picture stream goes through a studio route that adds the signed-in person's token, like a run's live view.
  Finishing saves through the same path as the editors, then opens the test with a reminder to add checks.

## Consequences

- Recorded steps read like hand-written ones and survive restyling better than CSS.
- Elements with no name (an unlabelled checkbox in a list) get `nth`, which breaks when the order changes. The guide
  says to give them a label or a `data-testid`.
- The name computation is a simplified accessible-name algorithm; a page that names elements in unusual ways may get
  a target that the engine's locator does not match the same way. The recorded flow is validated, but not replayed,
  before it is saved.
- Typing a URL into the address bar is not recorded; start a new step with `--url` instead.
- A recording in the API lives in one API process; with several API instances behind a load balancer, its
  requests must reach the same one (sticky sessions), or it is not found.

## Alternatives considered

- **Playwright's code generator (`codegen`).** Not public in `playwright-core`, and its locators would need
  translating.
- **Working out targets in Node after each event.** The element is often gone by then.
- **Recording a `goto` for every navigation.** Most navigations follow a click, which replays them already.
