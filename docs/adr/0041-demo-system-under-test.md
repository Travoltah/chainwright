# 0041: The end-to-end demo tests Demo Money, a small system kept in the repository

- Status: Accepted
- Date: 2026-12-13

## Context

Release 0.1 ends with an end-to-end demo (build plan 7.1): a cash-out flow written in the studio, run through
Temporal with evidence in storage, and its failure filed in Jira. A demo needs a system to test that anyone can
start, that has the channels Chainwright can drive today (API, database, web), and that can be made to fail on
purpose. The reference cash-out flow also uses USSD and SMS, which are not built yet.

## Decision

1. **Demo Money** (`services/demo-money`) is a small mobile-money service in this repository: a cash-out API, a
   wallets database and an agent portal. It is a system under test, not part of Chainwright: no Chainwright package
   depends on it, and Chainwright's images do not contain it.
2. **It runs in Compose under the `demo` profile**, on port 8070, with its own `demo_money` database on the stack's
   Postgres. Nothing starts it unless the profile is asked for.
3. **Flows check balances through a read-only login** (`demo_money_reader`) that Demo Money creates, so the demo
   shows test connections with only the rights they need.
4. **Secrets are written once.** Demo Money reads its token and passwords from the same `deploy/compose/secrets/`
   files the API and orchestrator give to flows (`*_FILE` settings).
5. **A fault switch makes the demo fail on purpose.** `double-fee` takes the fee twice while the API still reports the
   normal fee, so only the cross-channel balance check catches it. This shows why Chainwright checks the database,
   not just the API's answer. It is switched at `PUT /api/admin/fault` or with `DEMO_MONEY_FAULT`.
6. **The demo flow uses API, database and web steps** (`examples/demo/flows/payments/cash-out.flow.yaml`). The
   reference flow with USSD and SMS stays as the target for when those channels exist.

   *Update (build plan 9.5):* those channels now exist. Demo Money has a USSD menu and sends receipt SMS over SMPP to
   Telco Sim ([ADR 0045](0045-sms-via-telco-sim.md)), and the demo flow is the reference flow: USSD, API,
   database, SMS and web.

## Consequences

- The demo runs offline on one machine, and the same flow runs in CI against Postgres as an integration test.
- Demo Money is one more workspace package, so its manifest is copied in every image's Dockerfile (needed by
  `npm ci`), although only its own image runs it.
- Its admin endpoints (fault, reset, reversals) are protected by the same token as the rest of its API; it is a
  demo and must not hold real data.

## Alternatives considered

- **A public demo API** (like dummyjson.com): no database or agent portal to check, and no way to switch on a bug.
- **Mocks generated from an API description:** show requests and answers, but not a balance in a database that the
  API's answer can disagree with.
