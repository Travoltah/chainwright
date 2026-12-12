# 0038: Run recordings are stored with the run, in evidence storage, behind the run's read permission

- Status: Accepted
- Date: 2026-12-11

## Context

[ADR 0037](0037-browser-video-and-trace.md) records a browser video and a Playwright trace for each run (one flow, or
one data row) when the environment sets `web.video` or `web.trace`, and returns them from `runFlow` as run evidence.
The CLI writes them to files. Runs started from the API or the studio recorded them and then dropped them. Build plan
slice 6.7b keeps them.

Constraints:

- Recordings belong to a flow run or data row, not to a step: they are complete only after the run's last step.
- Videos and traces are megabytes, too large for a database row; screenshots already go to S3-compatible storage
  ([ADR 0018](0018-evidence-storage.md)).
- In Temporal mode the browser lives on one worker between steps (ADR 0017); only that worker has the files.
- A trace holds every value an action typed, including secrets, and cannot be masked (ADR 0037).

## Decision

1. **A `run_recordings` table.** One row per flow run or data row that kept a recording: the run, the flow file,
   flow id and data row, and an `evidence` list in the same form as a step's (`{ kind, label, contentType,
   artifact: { key, bytes } }`). Orchestrated rows link to their flow run, at most one each, so a repeated activity
   replaces its row instead of adding one.
2. **Files go to evidence storage, like screenshots.** `storeEvidence` uploads `video` (WebM) and `trace` (zip)
   entries under `runs/<run>/…/recordings` and keeps only their key. Without storage (`CW_ARTIFACTS_ENDPOINT` unset),
   the entries are kept with a message saying recordings need evidence storage; the files themselves are dropped.
3. **Who stores them.** The in-process executor stores a flow's recordings when the flow finishes. In Temporal mode,
   the `endRun` activity, which already runs on the worker holding the browser, works out from the stored steps
   whether the flow run passed (for `on-failure`), closes the browser and stores what it kept.
4. **Read like other evidence.** `GET /v1/runs/:runId` returns `recordings` with a short-lived signed download link
   for each file. Anyone who can read the run (viewer and up) can download them. The studio shows a step's
   recording under the step: the video plays on the page; the trace is a download with how to open it.
5. **Secrets in traces stay a known limit.** Traces are not masked. They are off by default, the links expire
   (`CW_ARTIFACTS_LINK_SECONDS`), and the guides and the studio say that traces hold typed secrets.

## Consequences

- A failed web run started from the studio, a schedule or a pull request check can be watched and stepped through
  without running it again locally.
- Evidence storage grows by the size of each kept recording; `on-failure` keeps it small. Nothing removes old files
  yet, as for screenshots.
- A Temporal worker that stops before `endRun` loses the run's recordings with its browser; the steps' results are
  unaffected.
- Anyone with viewer access to a project can see what was typed into the browser in its traces. Projects that test
  with real secrets should leave `web.trace` off or use `on-failure` with test accounts.

## Alternatives considered

- **A `recordings` column on `runs`.** Parallel flows and Temporal activities would update one row at the same time,
  and a repeated activity would add duplicates; a table with one row per flow run avoids both.
- **Attaching recordings to the last web step.** Rejected in ADR 0037: steps are already stored and streamed when
  the browser closes.
- **Owner-only access to traces.** Viewers can already read every step's requests, responses and screenshots; a
  separate role for one file kind would be surprising. Turning traces off is the control.
