# Chainwright: instructions for AI assistants

This file tells Claude Code (and other AI assistants) how to work in this repository.

## Project

AI-driven, cross-channel test automation platform. TypeScript monorepo using npm workspaces.
Read `docs/architecture/overview.md` before larger changes and `docs/roadmap.md` to see what is built.

## Build plan (read first, every session)

`docs/build-plan.md` is the ordered plan for the whole project. At the start of every session, follow its
**Session protocol**: check **Current position**, run `git status`, and continue the first unticked slice.
Uncommitted changes are a previous session's unfinished slice: review and finish them, don't start over.
Keep running notes in `.wip/notes.md` (git-ignored) while working. Finish each slice in one commit that
ticks it and updates Current position.

## Commands

- `npm install`: install dependencies
- `npm test`: build (tsc -b) and run all tests with node:test
- `npm run validate:examples`: validate the example flows with the CLI
- `npm run compose:check`: validate the Docker Compose file
- `node apps/cli/dist/bin.js <command>`: run the CLI after a build

## Rules

1. **Documentation ships with every change.** Any change to behaviour, the flow format, CLI options,
   configuration or architecture updates the matching page under `docs/` in the same commit, plus an
   entry under "Unreleased" in `CHANGELOG.md`. Significant decisions get a new ADR in `docs/adr/`.
2. **Source and docs must agree.** These pairs must stay in sync:
   - `packages/flow-schema/src/schema.ts` and `docs/reference/flow-format.md`
   - `packages/engine/src/runner.ts` and `docs/architecture/engine.md`
   - `apps/cli/src/main.ts` and `docs/guides/cli.md`
   - `docs/reference/flow-format.md` and `apps/mcp/src/flow-format.generated.ts` (run `npm run sync:mcp-reference`)
3. **Tests ship with every change.** Add or update tests next to the code (`*.test.ts`). `npm test` must pass before committing.
4. **Conventional Commits**: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`, `ci:` with an optional scope, for example `feat(engine): add SMS adapter`.
5. **No secrets in the repo.** Never commit `.env` files or real credentials. Write database settings as separate
   fields (host, port, user, password), not as connection URLs with embedded credentials; the local secret
   scanner blocks those.
6. **ESM with NodeNext**: relative imports end in `.js`. Strict TypeScript; avoid `any`. Exception: files in
   `apps/studio/src/lib` import each other with `.ts` endings (rewritten to `.js` when compiled), because Next's
   bundler does not map `.js` imports to `.ts` files (ADR 0028).
7. **Plain user-facing messages.** Errors say what went wrong and how to fix it, in plain words.
8. **Push after each completed change**: commit, then `git push` to `origin main`.
