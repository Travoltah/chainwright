# Contributing to Chainwright

## Set up

1. Install Node.js 22 or later (24 recommended; see `.nvmrc`) and Git.
2. Clone the repository and run `npm install`.
3. Run `npm test`. Everything should pass before you start.
4. Optional: install Docker and start the infrastructure with the [Docker Compose guide](docs/operations/docker-compose.md).

## Workflow

1. Create a branch from `main`, for example `feat/sms-adapter`.
2. Make the change with its tests.
3. Update the documentation in the same change (see below).
4. Run `npm test` and `npm run validate:examples`.
5. Commit with a [Conventional Commit](https://www.conventionalcommits.org/) message and open a pull request.

CI runs the same checks on every push and pull request (`.github/workflows/ci.yml`).

## Documentation is part of the change

A change is not done until its documentation is updated:

| If you change | Update |
|---|---|
| The flow format (`packages/flow-schema/src/schema.ts`) | `docs/reference/flow-format.md` |
| Run behaviour (`packages/engine/src/runner.ts`) | `docs/architecture/engine.md` |
| CLI commands or options (`apps/cli/src/main.ts`) | `docs/guides/cli.md` |
| Docker Compose services | `docs/operations/docker-compose.md` |
| Security-relevant behaviour | `docs/security/security-model.md` |
| Anything user-visible | `CHANGELOG.md` under "Unreleased" |
| A significant technical decision | New ADR in `docs/adr/` (copy `docs/adr/template.md`) |
| What is built | `docs/roadmap.md` |

## Code style

- TypeScript in strict mode, ES modules with NodeNext resolution (relative imports end in `.js`).
- Two-space indentation, LF line endings (enforced by `.editorconfig` and `.gitattributes`).
- Tests use the built-in `node:test` runner and sit next to the code as `*.test.ts`.
- User-facing messages are plain and specific: say what went wrong and how to fix it.

## Commit messages

```
<type>(<optional scope>): <summary in the imperative>

<optional body explaining why>
```

Types: `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`, `ci`, `build`.

## Secrets

Never commit credentials, tokens or `.env` files. Flow files reference secrets as `${secrets.name}`;
values come from `CW_SECRET_<NAME>` environment variables locally and from a vault in production.
