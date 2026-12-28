# 0050: The studio makes tests from templates through the API, and projects keep their own in templates/

- Status: Accepted
- Date: 2026-12-28

## Context

Slice 13.3 brings process templates ([ADR 0049](0049-process-templates.md)) to the studio: a business tester
chooses a template, fills in a form and gets a test, without the CLI. The studio only talks to the API, which
already saves flows (and, for projects linked to GitHub, turns a save into a pull request, ADR 0031). A team's
own templates need a home that the API can read, as `cw new --templates` gives the CLI.

## Decision

- The API serves templates per project: `GET /v1/projects/:projectId/templates` lists them with their
  parameters, and `POST /v1/projects/:projectId/templates/:name/flow` returns the flow made with the values sent.
  Nothing is saved there; both need only read access, like `POST .../flows/validate`.
- A project's own templates are the `*.template.yaml` files in the `templates/` folder of its flows folder (or of
  the repository folder, for a linked project). They come first and hide Chainwright's of the same name, as
  `--templates` does for `cw new`. Templates with mistakes are listed apart with their mistakes, not hidden.
- The studio saves the made flow with `PUT .../flows/source`, the same call as its editors, so the checks, the
  audit log and pull requests for linked projects apply unchanged.
- Problems with values come back as `400 template_values` with `details.issues` whose `field` is
  `values.<parameter>`, so the form shows each next to its field. `templateValues` in flow-schema reports them by
  parameter for this.
- Finding and reading template files moves into `@chainwright/engine` (`findTemplates`, `loadTemplate`,
  `BUILT_IN_TEMPLATES`), shared by `cw new` and the API. The API image ships `templates/`.
- The made flow's opening comment says which tool made it ("with the studio" or "with cw new").

## Consequences

- One code path makes flows from templates in the CLI and the API, so a template that works with `cw new` works
  in the studio.
- A team adds a template by committing a file next to its tests; it is reviewed like any test change.
- Making a test is two calls (make, then save). Between them nothing is stored, so a refused save (the file
  exists, or a pull request fails) leaves nothing behind.

## Alternatives considered

- **One API call that makes and saves:** it would repeat the save path's pull request and audit handling, or
  call it internally with a second set of errors to report.
- **Rendering in the studio:** the studio would need to read template files, which it cannot, or receive
  template text over the API and run flow-schema in the browser bundle.
- **Templates stored in the database, edited in the studio:** useful later for teams without Git, but a second
  place for test content; files keep templates reviewable and shared with the CLI.
