# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Database channel with a Postgres driver: named connections in the environment file's `databases:` section, passwords only through `passwordSecret`, read-only transactions by default, `:name` parameters sent as real query parameters, the step timeout applied as `statement_timeout`, TLS options, and query/result evidence. See `docs/guides/databases.md` and ADR 0011.
- Validation error when a database query uses a `:name` that has no value in `params`.
- A plain-English hint when YAML fails because of unquoted brackets inside an inline `{ }` map.
- `cw run` rejects environment files with unknown sections or a database `password:` key.
- Adapters receive the attempt's `timeoutMs` and may implement `close()`; `AdapterRegistry.close()` closes them.
- Example `examples/flows/postgres-smoke.flow.yaml` and `examples/env/local.yaml` for the Compose Postgres.
- Postgres integration tests, run in CI against a Postgres service container.

### Changed

- CI uses `actions/checkout@v7` and `actions/setup-node@v7`, which run on a supported Node.js version (the v4 actions ran on deprecated Node.js 20). The CI guide examples match.

## [0.1.0] - 2026-11-22

### Added

- Monorepo foundation: npm workspaces, strict TypeScript project references, editor and Git settings.
- `@chainwright/flow-schema`: the flow file format (`*.flow.yaml`) with seven channels (web, api, db, ussd, sms, mobile, perf), setup/steps/teardown phases, extraction, assertions, retries and timeouts.
- Flow validation with line numbers: unknown keys, duplicate step ids, steps with neither an intent nor channel details, references to unknown or later steps, values that are referenced but not extracted, and secrets written in plain text.
- The `${...}` expression language: paths, numbers, text, parentheses and `+ - * /`, without `eval`.
- `@chainwright/engine`: deterministic run engine with value chaining between steps, regex and path extraction, assertion matchers, retries, per-step timeouts, secret masking, cleanup steps that always run, and JUnit XML reports.
- API channel adapter (HTTP/JSON) with request and response evidence and redacted auth headers.
- `cw` CLI: `cw validate` and `cw run` with `--env-file`, `--junit` and `--json`, secrets from `CW_SECRET_*` variables, and CI-friendly exit codes.
- Example flows: the reference cross-channel cash-out flow and a runnable public API smoke test.
- Docker Compose stack for local infrastructure: Postgres with pgvector, Redis, NATS, Temporal, MinIO and Keycloak, plus optional profiles.
- GitHub Actions CI: build, tests, example validation and Compose validation.
- Documentation: architecture, engine behaviour, flow format reference, guides, security model, roadmap and ten architecture decision records.

[Unreleased]: https://github.com/Travoltah/chainwright/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Travoltah/chainwright/releases/tag/v0.1.0
