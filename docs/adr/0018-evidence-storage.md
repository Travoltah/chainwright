# 0018: Evidence files in S3-compatible storage, with SeaweedFS in Docker Compose

- Status: Accepted
- Date: 2026-11-27

## Context

Steps produce evidence: requests, responses, queries, logs, transcripts and screenshots. Text evidence is small
and is stored in `run_steps.evidence` (jsonb). Screenshots are megabytes of binary data per web step, and
transcripts can grow long. Until now screenshots were dropped when results were stored ("Screenshots are not
stored yet"), so a failed web step run through the API showed no picture of the failure.

Evidence is written by two kinds of process: the API (in-process runs) and orchestrator workers (Temporal
runs). People read it through the API and, later, the studio in a browser. Screenshots can show personal data,
so links to them must not be guessable or permanent.

The architecture overview planned MinIO for this. In 2025 MinIO stopped publishing its community container
images: `minio/minio` on Docker Hub and the Quay mirror can no longer be pulled, so the Compose service defined
earlier never started.

## Decision

1. **Any S3-compatible storage.** Evidence files go to an S3 bucket through the AWS SDK for JavaScript
   (`@aws-sdk/client-s3`, path-style addressing). Settings are separate fields: `CW_ARTIFACTS_ENDPOINT`,
   `CW_ARTIFACTS_PUBLIC_ENDPOINT`, `CW_ARTIFACTS_BUCKET` (default `chainwright-evidence`), `CW_ARTIFACTS_REGION`,
   `CW_ARTIFACTS_ACCESS_KEY`, `CW_ARTIFACTS_SECRET_KEY` and `CW_ARTIFACTS_LINK_SECONDS` (default 900). Without
   an endpoint, evidence files are not kept, and the step evidence says how to turn storage on.
2. **SeaweedFS in Docker Compose.** The `evidence` service runs `chrislusf/seaweedfs` (Apache 2.0, actively
   released) with its S3 gateway on port 8333, credentials from `EVIDENCE_ACCESS_KEY` and
   `EVIDENCE_SECRET_KEY`. Production can use AWS S3, a managed S3 service or any S3-compatible server instead.
3. **What becomes a file.** Screenshots and transcripts. Requests, responses, queries and logs stay inline.
   Files are uploaded before the step's row is written. The row keeps `{ artifact: { key, bytes } }` in place of
   the content. Keys are fixed by the step's place (`runs/<run id>/<flow run id>/step-<n>/<i>-screenshot.png`,
   or `runs/<run id>/step-<n>/...` for in-process runs), so a repeated activity overwrites the same objects.
4. **A failed upload does not fail the step.** The evidence entry says the file could not be stored and why;
   transcripts then stay inline.
5. **Short-lived signed links.** `GET /v1/runs/:runId` adds `download: { url, expiresAt }` to each file. Links
   are signed when the run is read, for the address browsers use (`CW_ARTIFACTS_PUBLIC_ENDPOINT`), and are never
   stored. A link opens one object until it expires and needs no API token. The bucket itself stays private.
6. **The bucket is created on first use** if it does not exist.

### Later changes

- Some transcripts stay inline, because the run page draws them and they are short: USSD sessions
  (`text/x-ussd-session`, slice 8.4b) and web and mobile action logs (`text/x-action-log`, one masked line per action,
  slice 19.4b). Other transcripts are still files.

## Consequences

- Failed web steps show what the browser saw, in both executor modes, and `run_steps` stays small.
- The API and the workers both need the storage settings. Workers need them to upload; the API needs them to
  upload (in-process runs) and to sign links.
- Anyone holding a link can open that file until it expires; keep `CW_ARTIFACTS_LINK_SECONDS` short. Text
  evidence is masked by the engine before it is uploaded. Screenshots are images and cannot be masked, so a
  secret visible on screen is visible in the screenshot.
- Files outlive their runs for now: deleting a project deletes its runs but not their files. Retention and
  deletion are follow-up work.
- The overview, the build plan and the Compose guide now name SeaweedFS (or "S3-compatible storage") instead of
  MinIO.

## Alternatives considered

- **Keep MinIO from another source** (building it from source, or an unmaintained third-party image): no
  maintained, freely pullable image exists.
- **RustFS** (a newer, MinIO-like server): promising, but younger than SeaweedFS; switching later only changes
  the Compose service.
- **Screenshots in Postgres** (`bytea` or base64 in jsonb): simple, but bloats the control-plane database and
  its backups, and every run read would carry megabytes.
- **The API streams files itself** (`GET /v1/runs/:runId/evidence/:key` behind the token): no extra address for
  browsers to reach, but every download passes through the API process. Signed links let the storage serve
  files directly, and a proxy route can still be added for installations where browsers cannot reach storage.
