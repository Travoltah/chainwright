# 0037: Browser videos and Playwright traces are recorded per run, opt-in, and kept as run evidence

- Status: Accepted
- Date: 2026-12-09

## Context

A web step leaves a transcript of its actions and screenshots (after the step and at a failure). For a failure
that depends on what happened between two screenshots (a spinner that never stopped, a field that cleared itself,
a redirect), people want to watch what the browser did, or open a Playwright trace with the DOM, network and
console at every action. Build plan slice 6.7 asks for both.

Constraints:

- Playwright records a video and a trace for a browser session (a browser context), not for one action. A run
  (one flow, or one data row) has one session (ADR 0014: one session per run), across all of its web steps.
- A video file is complete only when its session closes, which is after the run's last step.
- Recording costs time and disk; videos need Playwright's ffmpeg.
- A trace holds every value an action used, including values typed from `${secrets.*}`; it is a zip file that
  the engine's masking cannot change.

## Decision

1. **Two environment settings, off by default.** `web.video` and `web.trace` take `off`, `on-failure` or `on`.
   `on-failure` records every run and keeps the recording only when the run did not pass. The CLI's `--video` and
   `--trace` override them for one run.
2. **One recording per browser session.** The Web adapter starts the video and the trace when it opens a run's
   session and saves them when it closes it. A session that ends early (a step timed out, so the page is in an
   unknown state) keeps its recording, and the run's later web steps get a new session with its own; they are
   labelled "Browser video 1", "Browser video 2".
3. **Run evidence, not step evidence.** `ChannelAdapter.endRun(runId, { passed })` may return evidence;
   `runFlow` passes whether the run passed and puts what comes back in `RunResult.evidence`. New evidence kinds
   `video` (WebM) and `trace` (zip) hold base64 data like screenshots and are never masked. Callers that end runs
   without an outcome (`endRun(state, adapters)`) get what was recorded, as for a run that did not pass.
4. **Files with `--evidence`.** The CLI writes them as `run-<n>-browser-video.webm` and
   `run-<n>-playwright-trace.zip` next to the run's step files; without `--evidence` it says they were not saved.
5. **Storage in the API and the studio comes next** (slice 6.7b): runs started there record when the environment
   asks, but keep nothing yet.

## Consequences

- A failed web run can be watched and stepped through: `npx playwright-core show-trace run-2-playwright-trace.zip`.
- `on-failure` costs the recording time on every run; `off` stays the default.
- Traces contain typed secrets and videos show what is on screen. The guides say to use test accounts and keep
  evidence folders where reports are protected.
- CI and machines that record video install ffmpeg with the browser; without it the run stops with a message that
  says how to install it or turn video off.

## Alternatives considered

- **One video or trace per step.** Traces can be cut into chunks per step, but videos cannot, and a failure often
  starts in an earlier step; one recording per run shows the whole story.
- **Attaching recordings to the last web step.** Step results are already reported (and stored, in the API) when
  the session closes; changing a finished step would break live events and replays.
- **Masking secrets in traces.** The trace format is not ours to rewrite safely; documenting it and keeping traces
  off by default is clearer than a partial mask.
