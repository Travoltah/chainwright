# 0043: CI audits dependencies with npm audit and scans for secrets with a script in the repository

- Status: Accepted
- Date: 2026-12-14

## Context

The security pass (build plan 7.3) found no vulnerable dependencies and no committed secrets, but nothing checked
either on later changes. Common secret scanners (gitleaks, trufflehog) are separate binaries to download and trust;
this repository's rule is to avoid adding executables that contributors must install. Everything Chainwright runs is
Node, so `npm audit` covers all its dependencies.

## Decision

1. **A `security` job in CI** runs on every push and pull request, with the whole Git history checked out.
2. **Dependency audit:** `npm run audit:deps` (`npm audit --audit-level=moderate`) fails the job on any known
   vulnerability of moderate severity or worse, in runtime or development dependencies.
3. **Secret scan:** `scripts/secret-scan.mjs` (`npm run secret-scan`) checks the tracked files, and with `--history`
   every line added in any commit on any branch. It knows the formats of the keys Chainwright and its users handle
   (Anthropic, OpenAI, NVIDIA, AWS, GitHub, Google, Slack, Atlassian, Chainwright's `cwt_` tokens), private keys,
   signed JSON web tokens and passwords in connection URLs; since slice 18.1 also Figma tokens, Slack incoming-webhook
   URLs, Teams webhook URLs and signed Teams or Power Automate workflow URLs. It skips obvious placeholders (`CHANGE_ME`, `<...>`,
   `${...}`) and lines marked `secret-scan: allow`, prints only the first four characters of a finding, and exits
   with 1 when it finds anything.

## Consequences

- A vulnerable dependency or a committed key fails CI. A dependency advisory with no fix yet also fails CI; the
  answer is an override in `package.json` or a recorded, dated exception, not a lower audit level.
- Pattern-based scanning misses secrets without a recognisable format (a random database password on its own line).
  The rule against connection URLs with credentials and the validation of environment files cover the common cases.
- Fake keys in tests must be built from pieces or marked `secret-scan: allow`.
- Container image scanning, signed images and SBOMs are still planned.

## Alternatives considered

- **gitleaks or trufflehog in CI only:** wider rule sets, but contributors cannot run the same check locally without
  installing the binary. Can be added beside the script later.
- **GitHub secret scanning and Dependabot:** useful, and the repository owner can turn them on, but they live outside
  the repository and do not run on a contributor's machine.
