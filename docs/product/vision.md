# Product vision

## The problem

Business processes such as agent cash-out, loan disbursement, SIM swap or order-to-delivery cross many
systems: a customer action on USSD or a mobile app, API calls, database writes, an SMS notification and a
back-office screen. Most test tools check one of these at a time, so the hand-offs between systems,
where many real defects hide, go untested. Script-based tools are also slow to write and break whenever
the UI changes.

## What Chainwright is

A test automation platform where **one test follows the whole process** across USSD, API, database,
SMS, web, mobile and performance, with each step's output feeding the next. AI agents write and maintain
the tests; a deterministic engine runs them.

## Who it is for

| Person | What they do in Chainwright |
|---|---|
| Business tester (manual QA, business analyst) | Writes tests in plain English, records them, reads results; no code |
| Automation engineer | Reviews compiled detail, writes custom steps, wires CI |
| QA lead / admin | Connects systems once per project, manages environments and access |
| Release manager | Reads release readiness by business process |

The primary market is fintech and telco (mobile money, banking, airtime), where USSD + API + DB + SMS
processes are common and poorly served by existing tools.

## Principles

1. **AI writes and repairs tests; it does not run them.** Runs follow compiled plans, so they are fast,
   cheap, repeatable and auditable. AI is used at run time only when a step fails (healing, triage).
2. **Processes first.** The unit of testing is a flow across channels with shared context.
3. **Tests live as code.** Flows are YAML in the team's Git repository. The visual studio and the YAML are
   two views of the same file, and every change, including AI repairs, is a reviewable diff.
4. **Every AI decision is reviewable.** Repairs, generated tests and diagnoses show evidence and a
   confidence score; nothing changes silently.
5. **One plugin contract.** Channels and integrations are plugins; the core does not change to add one.
6. **Secure for regulated customers.** SSO, RBAC, a secrets vault, PII redaction before any AI call,
   self-hosted model support and an on-premises install.

## No-code experience

Day-to-day testing needs no code. Testers can:

1. Write steps as sentences, for example "Check the wallet balance went down by the amount plus the fee".
2. Record steps by clicking through the web or mobile app.
3. Generate test cases from a Jira story or Figma prototype.
4. Start from process templates (cash-out, P2P transfer, airtime, loan disbursement, SIM swap, KYC).
5. Import existing manual test cases from Excel.

The AI asks a question when a step is unclear instead of guessing, every step can be tried on its own,
and failures are explained in plain words with evidence. Engineers can switch to the full technical view.

## Design references

The blueprint, wireframes and clickable prototype are linked from [design/README.md](../design/README.md).
