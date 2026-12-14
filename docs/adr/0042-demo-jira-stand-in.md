# 0042: The demo files its failure in Demo Jira, a local stand-in, reached over plain HTTP only by name

- Status: Accepted
- Date: 2026-12-14

## Context

The end-to-end demo ends with its failure filed in Jira (build plan 7.1c). Not everyone running the demo has a Jira
Cloud site and an API token, and the demo should run offline on one machine ([ADR 0041](0041-demo-system-under-test.md)).
Chainwright sends Jira credentials only to `https://` sites, or to `http://` on `localhost` for tests
([ADR 0033](0033-jira-defects.md)). Inside Docker Compose a local stand-in is reached by its service name, over plain
HTTP, so that rule refuses it.

## Decision

1. **Demo Jira** (`services/demo-money/src/jira.ts`) is a small stand-in for Jira Cloud in the Demo Money package. It
   answers only the REST calls Chainwright's Jira connector makes (the account, the project, the search for an open
   issue by label, creating an issue, comments), with basic authentication, and shows the issues as web pages with
   a **Mark as done** button. Issues are kept in memory. Its tests drive it with Chainwright's own Jira client.
2. **It runs in Compose under the `demo` profile** as `demo-jira` on port 8071, from the Demo Money image, with its
   token in `deploy/compose/secrets/demo_jira_token`.
3. **`CW_JIRA_HTTP_HOSTS`** names hosts the API may reach over plain HTTP, besides `localhost`. Compose sets it to
   `demo-jira`; unset, nothing else changes. Every other site must still be `https://`.
4. **`npm run demo:seed` links the demo project to Demo Jira**, unless the project is linked to another Jira site, which
   it keeps. With a real Jira site, the same failure is filed there.

## Consequences

- The demo's last step runs without an account, and the filed issue can be opened in a browser.
- The issue links Chainwright stores name `http://demo-jira:8071`, the address inside Docker; people open
  `http://127.0.0.1:8071` instead. The guide says so.
- The Demo Jira token travels unencrypted on the Compose network. It is a made-up token for a made-up project; real
  Jira tokens still go only over HTTPS.
- Demo Money's package depends on the Jira connector for its tests, so its image build copies the connectors.

## Alternatives considered

- **Requiring a real Jira site:** the most faithful, but the demo would stop at an account sign-up.
- **The test double in `@chainwright/jira/testing`:** it listens on `127.0.0.1` with a random port and has no pages to
  look at; it stays a test helper.
- **HTTPS with a self-signed certificate:** would need the API to trust an extra certificate authority, a bigger
  change than naming one host.
