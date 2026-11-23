# 0009: npm workspaces instead of pnpm and Turborepo

- Status: Accepted
- Date: 2026-11-22

## Context

The blueprint proposed pnpm with Turborepo. The development machine runs Node.js 25, which no longer
bundles Corepack, so pnpm would need a separate install on every machine and CI runner. The repository
currently has three packages.

## Decision

Use npm workspaces with TypeScript project references (`tsc -b`) for builds. Revisit Turborepo or Nx
when build times or package count make caching worthwhile.

## Consequences

- Works with a stock Node.js install; `npm ci` in CI.
- No build caching across packages yet; `tsc -b` is incremental, which is enough at this size.

## Alternatives considered

- **pnpm + Turborepo:** faster installs and caching, but an extra tool to install everywhere for little gain today.
