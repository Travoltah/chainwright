# 0028: The visual builder draws the YAML and writes back into it

- Status: Accepted
- Date: 2026-12-01

## Context

Build plan slice 4.6 adds a visual builder to the studio: a React Flow view of a flow, "two-way with the YAML (edits
in either show in the other)". Flow files are YAML that people also read and review (and, from M5, keep in Git), with
comments that matter. The plain-English editor (ADR 0027) already writes changes into the YAML document so comments
and untouched steps keep their exact text.

## Decision

1. **The YAML text is the single source of truth.** The diagram is drawn from it on every change; there is no second
   model of the flow to keep in step. Typing in the YAML redraws the diagram straight away.
2. **Diagram edits are written into the text** with the plain-English editor's `applyDraft`: adding, removing,
   reordering, moving a step to another section (before the test, steps, afterwards), and changing a step's sentence,
   channel or id. Comments and untouched steps keep their exact text, including the spacing inside inline `[ ]` and
   `{ }`, which the YAML library would otherwise rewrite in one style for the whole file.
3. **The diagram shows the flow, it does not invent one.** One column per section, steps in run order, joined in the
   order they run; the hand-over to the clean-up is marked because it runs even after a failure. Each step shows its
   channel, its sentence, a one-line summary of its technical part (such as `GET ${env.api}/balance`), its checks and
   saved values, and its problems. Connecting steps by hand is not offered: a flow runs its steps in order.
4. **Channel details are changed in the YAML.** The diagram edits what a business tester decides (what the step does,
   its order and channel); the request, query or screens stay in the YAML pane next to it. As in the plain-English
   editor, a new sentence or channel on a written step removes its technical part so the Author writes it again.
5. **YAML that cannot be read freezes the diagram** at its last good state with the line of the problem, until the
   text is fixed. Validation runs in the browser with the same `@chainwright/flow-schema` package the API uses, so
   problems show on the step and line while typing; the API checks again when saving.
6. **Selection follows across both:** selecting a step selects its lines in the YAML, and the cursor in the YAML
   selects the step it is in.
7. **Saving uses the same API** as the plain-English editor (`PUT .../flows/source`, Author role, `hash` against lost
   updates). People who can read a project can open the builder read-only.

## Consequences

- Business testers can see and rearrange a test without reading YAML, while technical testers keep full control of
  the file; neither edit loses the other's work.
- The studio's bundle includes the flow-schema validator (and zod), about the size of a small chart library.
- The studio's `src/lib` files import each other with `.ts` endings (rewritten to `.js` when compiled for the tests),
  because Next's bundler does not map `.js` imports to `.ts` files.
- Very long flows make a tall diagram; the canvas pans and zooms, and the YAML pane remains the overview.

## Alternatives considered

- **A graph model as the source, YAML generated from it:** simpler two-way logic, but comments and formatting would
  be lost on every diagram edit, and hand-written files would change shape when opened.
- **Free-form canvas with saved positions:** positions would have to be stored in the flow file or elsewhere, and
  the order of steps would no longer be obvious from the drawing.
- **Editing channel details in diagram forms:** a form per channel duplicates the flow format and goes stale as it
  grows; the YAML pane, with problems shown inline, is already next to the diagram.
