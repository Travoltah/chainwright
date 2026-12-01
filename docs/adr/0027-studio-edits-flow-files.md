# 0027: The studio edits flow files through the API, with the AI Author

- Status: Accepted
- Date: 2026-12-01

## Context

Build plan slice 4.5 lets people write a test as plain-English sentences in the studio, have the AI Author write
the technical part of each step, answer its questions, and accept the result into the flow. Until now the API only
read flow files: a project's flows are a folder inside `CW_FLOWS_ROOT`, mounted read-only in Compose, and Git sync
arrives in M5. The Author runs in the CLI (`cw author`), directly or through the LLM gateway (ADR 0021).

## Decision

1. **The API saves flow files** in the project's folder: `PUT /v1/projects/:projectId/flows/source` with `file`,
   `content` and `hash`. Only `*.flow.yaml` files inside the project folder (after following links), up to 1 MB,
   and only valid flows: a step that only has a plain-English intent is valid. The file is written to a temporary
   file and renamed, so readers never see half a file. Each save is written to the audit log (`flow.create`,
   `flow.update`).
2. **No lost updates.** Reading a flow returns the SHA-256 `hash` of its text. A save sends the hash it loaded and
   is refused with `409 flow_changed` if the file changed meanwhile; `hash: null` creates a file and is refused with
   `409 flow_exists` if one is there.
3. **The Author runs in the API** for the studio: `POST /v1/projects/:projectId/flows/author` takes the draft text,
   the steps to write and an environment whose setting and secret names the Author may use. It runs `authorFlow`
   (the same code as `cw author`) through the LLM gateway (`CW_GATEWAY_URL`, `CW_GATEWAY_TOKEN`, counted against
   the project), and returns the proposals, questions and the updated text. **Nothing is saved**: the person checks
   the result and saves.
4. **One step per request.** The studio asks the Author for one step at a time, so each request ends within minutes
   (HTTP clients give up after about five) and the page can show progress.
5. **Answers go into the sentence.** As with `cw author`, when the Author asks a question the answer is added to the
   step's sentence and the Author is asked again; the file always says what the step should do in plain English.
6. **The editor keeps the YAML.** Edits are applied to the YAML document, so comments and steps that were not touched
   keep their exact text. A changed intent or channel removes that step's channel details and the Author's comment,
   so the Author writes it again; a step labelled by `name` keeps its hand-written details when relabelled.
7. **Roles:** writing (`flows.write`) and asking the Author (`flows.author`) need the Author role.
8. **Compose** mounts the flows folder writable for the API (the orchestrator keeps it read-only) and gives the API
   the gateway's address and token.

## Consequences

- Business testers can create and change tests without touching YAML, and the files stay readable and reviewable.
- Studio edits change files on the API's disk. In Compose the default `CW_FLOWS_DIR` is the repository's `examples`
  folder, so point it at your own tests folder; until Git sync (M5) there is no history beyond the audit log and
  whatever version control the folder has.
- The Author's output is only as good as the model behind the gateway. Live checks with the free NVIDIA model wrote
  steps that passed validation but failed when run (a matcher with a space after its colon, an assert path written
  as a `${...}` reference); tightening validation so the Author corrects these is recorded in the build plan.
- A long Author request holds an API connection for up to a couple of minutes per step.

## Alternatives considered

- **Keep drafts in the database until Git sync:** no file writes, but a second place for tests that runs would not
  see, and a migration of drafts when Git arrives.
- **Write through Git now:** the right end state, planned for M5; too large for this slice.
- **Compile the whole flow in one request:** simpler, but slow models exceed HTTP time limits and the page cannot
  show progress.
- **Run the Author in the studio server:** the studio would need gateway credentials and its own copy of the
  validation rules; the API already has both.
