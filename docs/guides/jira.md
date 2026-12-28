# Defects in Jira

A project can file each failing test of a failed run as an issue in a Jira Cloud project. While that issue is open,
later failures of the same test are added to it as comments, so a test that fails every night is one issue, not
thirty. Each issue says which step failed and why, lists the checks that failed (expected and actual), and links to
the run in the studio, where the steps, requests, responses and screenshots are. How it works is in
[ADR 0033](../adr/0033-jira-defects.md).

You need:

1. a Jira account for Chainwright, and an API token for it;
2. the token on the server, as a secret;
3. the project linked to Jira in the studio.

## 1. An account and an API token

Use a Jira account that may **browse** the Jira project, **create issues** and **add comments**. A separate account
such as `qa-bot@acme.example` makes it clear in Jira which issues Chainwright filed; your own account works too.

Signed in as that account, open <https://id.atlassian.com/manage-profile/security/api-tokens>, select **Create API
token**, name it `Chainwright` and copy the token. Treat it like a password: it can do in Jira whatever the
account can.

## 2. Put the token on the server

The API reads the token from its secret store when it files an issue; the database and the studio only ever hold
the secret's **name**, by default `jira_api_token`.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md#secrets-for-runs)):

```bash
printf '%s' 'the-api-token' > deploy/compose/secrets/jira_api_token
```

Git ignores the files in `deploy/compose/secrets/`. The API reads the folder when it needs the token, so no restart
is needed. **Running the API yourself:** put the same file in the folder `CW_SECRETS_DIR` points at.

Set `CW_STUDIO_URL` to the studio's address as people reach it, so each issue links to its run (Compose defaults
to `http://localhost:3001`, which only works on the machine running Compose).

## 3. Link the project

In the studio, open the project's **Project settings**. Under **Defects in Jira** (Admins and Owners):

| Field | Value |
|---|---|
| Jira site | Your Jira Cloud address, for example `acme.atlassian.net` |
| Project key | The letters before the issue numbers, such as `PAY` in PAY-12 |
| Issue type | The type new issues get, usually `Bug` |
| Account email | The account from step 1 |
| API token secret | The secret's name from step 2, `jira_api_token` unless you chose another |
| Labels | Optional, separated by commas, for example `regression` |

Select **Link Jira**. Chainwright signs in to Jira with the token and checks the project and the issue type before
it saves, and puts any problem next to its field. From then on, failed runs are filed; runs that failed earlier are
not. **Stop filing in Jira** unlinks; issues already filed stay in Jira.

With the API: `PUT /v1/projects/<slug>/jira` with
`{"site": "https://acme.atlassian.net", "projectKey": "PAY", "email": "qa-bot@acme.example"}`
([control plane](../architecture/control-plane.md#jira-defects-built-in-slice-55)).

The site must be an `https://` address. The only exceptions are `localhost` and hosts named in the API's
`CW_JIRA_HTTP_HOSTS`, which Docker Compose sets to `demo-jira`: Demo Jira, the end-to-end demo's local stand-in
([demo](demo.md#5-the-failure-filed-in-jira), [ADR 0042](../adr/0042-demo-jira-stand-in.md)).

## What gets filed

- **One issue per failing test** of a run that ends *Failed*, whichever way it started: from the studio, a schedule
  or a pull request check ([GitHub guide](github.md#5-pull-request-checks)). A test file that cannot run counts too.
  Runs that are cancelled or could not finish are not filed.
- The issue is titled *Agent cash-out fails at "The withdrawal is accepted"* and labelled `chainwright` and
  `chainwright-<code>`, a label that names the test. While an issue with that label is open, the test's next
  failures become comments on it. Once it is done (any status in Jira's *Done* category), the next failure opens a
  new issue.
- The issue (or comment) also says what the failure most likely is, when triage classified it: for example
  *Triage: Environment problem (90% sure, by a rule): ...*, with the suggested next step
  ([Self-healing and triage](../adr/0048-self-healing-and-triage.md)). Filing waits for triage, at most a minute.
- The run page in the studio lists the issues under **Jira**, with links. Filing happens within seconds of the run
  finishing; if Jira is down, Chainwright keeps trying for a few hours and the run page says why it is waiting.
- Each failure is filed exactly once, even if Jira answers slowly or a delivery is retried.

## Problems

| What you see | What to do |
|---|---|
| *The secret "jira_api_token" with the Jira API token is not set* | Create the secret file (step 2), then link again |
| *Jira refused the sign-in* | The email and token do not belong together, or the token was revoked: create a new token (step 1) and replace the secret file |
| *Jira has no project with the key …* | Check the key, and that the account can browse the project |
| *Jira project … has no issue type …* | Choose one of the types the message lists |
| *The Jira account may not work with …* on the run page | Give the account permission to create issues and add comments in the project |
| *Filing … in Jira; Jira is being tried again* | Jira could not be reached or was busy; nothing to do unless it lasts. Check the site address if it does |

Jira Data Center and Server are not supported yet (they use personal access tokens and an older API).
