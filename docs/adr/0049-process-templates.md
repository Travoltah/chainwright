# 0049: Process templates are flow files with a template section and {{name}} placeholders

- Status: Accepted
- Date: 2026-12-28

## Context

Milestone 13 gives teams a library of ready-made flows for common mobile money processes (cash-out, P2P,
airtime, loans, SIM swap, KYC). Each team's system differs in numbers, amounts, menu choices and texts, so a
template needs named parameters, a description of each, and a way to turn it into an ordinary flow: from the
CLI first (`cw new`, slice 13.1) and from the studio later (13.3).

Flows already use `${...}` for values computed during a run, so a template's parameters must not be confused
with those.

## Decision

- A template is a YAML file `<name>.template.yaml`: a flow with a `template:` section first (`name`, `title`,
  `description`, `parameters`). Each parameter has a `name`, a `description`, a `type` (`text` or `number`), and a
  `default` or an `example`, optionally `choices`.
- Placeholders are `{{name}}`, filled when the flow is made; `${...}` is untouched and evaluated during the run.
  A number parameter that is a whole value is written as a YAML number.
- Making the flow edits the text of the parsed YAML document's scalars and removes `template:`, so the
  template's comments and layout are kept and a value can never break the YAML or add keys. A placeholder may sit
  in a key written by the template (`body.{{levelField}}: ...`); it changes that key's text only. Values must be
  one line. The flow begins with a comment naming its template. (Corrected in 13.3: this said values only, but
  keys were always filled in too.)
- A template is checked before use: the name matches the file, placeholders and parameters agree, and the flow
  made from the defaults and examples passes `parseFlow`. The check lives in `@chainwright/flow-schema`
  (`parseTemplate`, `templateValues`, `renderTemplate`) so the CLI, API and studio share it.
- Chainwright's templates live in `templates/` at the repository root (the studio's templates: ADR 0050). `cw new --templates <folder>` adds a
  team's folder, searched first, so a team can replace a built-in template by name.
- `cw new` asks for missing values only when stdin and stdout are a terminal; otherwise it lists them with a
  `--set` example and exits with `2`, so it never hangs in CI.

## Consequences

- A template is readable and testable as a flow; a test in flow-schema checks every template Chainwright ships.
- The made flow is an ordinary file with no link back to the template: improving a template later does not change
  flows already made from it.
- The built-in templates are found relative to the CLI's code in the repository. A packaged CLI would need to
  ship `templates/` with it.
- Placeholders cannot change the flow's shape (add steps or keys); a template that needs a variant is a second
  template.

## Alternatives considered

- **Reusing `${...}` with a `params` namespace:** the run's expression evaluator would need to know about
  templates, and it would be unclear which values are fixed at creation and which at run time.
- **A general template engine (Handlebars, Nunjucks) on the text:** a new dependency, and text substitution can
  produce YAML that no longer parses or inject keys through a value.
- **Templates as rows in the database:** the studio (13.3) can still read them through the API; files keep them
  reviewable in Git and usable from the CLI without a server.
