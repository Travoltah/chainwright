# 0046: The MCP server is a thin client of the API that acts with the caller's own token

- Status: Accepted
- Date: 2026-12-16

## Context

Testers and developers increasingly work beside an AI assistant: Claude Code in the repository, Claude Desktop or
another client on their machine. They want to ask it "which payments tests do we have?", "run the cash-out smoke
tests on UAT" or "why did last night's run fail?" without leaving the conversation. The Model Context Protocol
(MCP) is how these assistants call outside tools (build plan M10).

Everything an assistant needs already exists in the control-plane API: projects, environments, the flow list and
flow source, runs and their masked step results, and short-lived evidence links. The API also already enforces who
may do what: tokens carry a role (Viewer < Runner < Author < Admin < Owner) and may be limited to one project, and
it never returns secret values ([ADR 0016](0016-control-plane-api.md)).

Two things are new. First, text that comes back from a system under test (a response body, a page's text, an SMS)
reaches a language model, so it can carry instructions meant to mislead the assistant. Second, MCP tool calls are
expected to answer within seconds to a few minutes, while a suite run can take much longer.

The official TypeScript SDK is at version 2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/client`,
stable since July 2026). It implements the 2026-07-28 specification and still answers clients on the 2025
revisions. It defines tool inputs and outputs with Zod 4, which the repository already uses.

## Decision

1. **`apps/mcp` (`@chainwright/mcp`) is a thin client of the API.** It holds no database connection, no secrets
   folder and no run engine. Every tool is one or a few calls to the public `/v1` API with the caller's token, so
   roles, project limits, masking and the audit log apply unchanged. It is built on the official SDK v2, with
   versions pinned exactly when 10.2 adds it.

2. **The tools.** Each has a Zod input schema, an output schema with `structuredContent`, and a short plain-text
   summary for clients that show text only.

   | Tool | What it does | API | Lowest role | Annotations |
   |---|---|---|---|---|
   | `list_projects` | Projects the token can see: slug, name, id, and where their flows come from | `GET /v1/projects` | Viewer | read-only |
   | `list_environments` | A project's environments: name, which sections it sets, its database connection names and the names of the secrets it needs; no setting or secret values | `GET .../environments` | Viewer | read-only |
   | `list_flows` | A project's flows: file, id, name, tags, channels, step and row counts, issues; optional `tags` and `excludeTags` | `GET .../flows` | Viewer | read-only |
   | `read_flow` | One flow file: its YAML text, outline (steps with id, name, channel, line) and issues | `GET .../flows/source` | Viewer | read-only |
   | `validate_flow` | Checks flow YAML without saving it, in the project's context (datasets next to `file` are found), and answers the issues with line numbers | `POST .../flows/validate` (new, 10.2) | Viewer | read-only |
   | `start_run` | Starts a run: `paths` or `tags`, `excludeTags`, `environment`, `row`, `failFast`; with `wait` (default true) it waits up to `waitSeconds` (default 60, at most 300) | `POST .../runs`, then `GET /v1/runs/:id` | Runner | not read-only, open world |
   | `list_runs` | A project's latest runs: id, status, trigger, flows, counts, started and finished times | `GET .../runs` | Viewer | read-only |
   | `get_run` | One run: status, summary counts, each flow's result, and each failed step with its flow, phase, name, channel, message and evidence links; `steps: "all"` adds every step | `GET /v1/runs/:id` | Viewer | read-only |

   - `start_run` never uses the API's own `wait: true`, which can block for as long as the run takes. It starts the
     run, then reads it every 2 seconds until it finishes or `waitSeconds` pass, sending MCP progress
     notifications when the client asks for them. A run that is still going is returned with status `running`
     and its id, and the summary says to call `get_run` later.
   - Runs started through MCP record `trigger: "mcp"`. The server sends `X-Chainwright-Client: mcp` and the API
     stores it on runs it starts (10.3).
   - `validate_flow` needs a new Viewer route, `POST /v1/projects/:projectId/flows/validate` (`file`, `content`),
     which runs the same checks as saving and stores nothing. The studio can use it too.
   - The project is given as its slug or id. Files are paths inside the project's flows folder, as `list_flows`
     gives them.

3. **The prompts.** Each is a template the client offers its user. The assistant does the work with the tools
   above.
   - `run_tests` (`project`, `selection`, `environment`): run the chosen tests and report the result, explaining
     any failure.
   - `explain_failure` (`runId`): read the run, say which step failed and what it expected and got, and judge
     whether the system under test or the test looks at fault, with the next thing to check.
   - `draft_flow` (`project`, `process`): write a flow file for a business process in the flow format, check it
     with `validate_flow` until it has no errors, and show it. Nothing is saved.

   **The resource:** `chainwright://reference/flow-format` is the flow-format reference
   (`docs/reference/flow-format.md`), copied into the package as `src/flow-format.generated.ts` by
   `npm run sync:mcp-reference` (a test fails when the copy is out of date), so `draft_flow` works without the
   repository. There are no other resources. Flows and runs are reached through tools, which check the
   token on every call.

4. **Authentication: the caller's API token, passed through.**
   - **stdio:** the server reads `CW_API_URL` (default `http://127.0.0.1:3000`) and `CW_TOKEN` from its
     environment, as the seed script does. The token goes in the client's configuration for the server, never in a
     repository file.
   - **HTTP:** each client sends `Authorization: Bearer <token>` to the MCP endpoint. The server checks that the
     header is there, then forwards the token to the API on that request only. It has no token of its own and
     keeps none. A Keycloak sign-in token works too, since the API accepts both
     ([ADR 0026](0026-studio-sign-in-with-keycloak.md)).
   - Every tool stays listed whatever the role. A call above the token's role ends as a tool error with the
     API's plain message, for example that starting runs needs the Runner role. The guide recommends a token
     limited to one project, with the Runner role, and an expiry.

5. **Transports.**
   - **stdio** for one person's assistant on their own machine: `node apps/mcp/dist/bin.js`, or the `cw-mcp`
     command when the package is installed. Logs go to stderr only.
   - **Streamable HTTP** in Compose, for a team: a `mcp` service on `127.0.0.1:8073`, path `/mcp`, using the
     SDK's stateless HTTP handler (one fresh server per request). Clients on the 2025 revisions are served
     statelessly too. It refuses requests whose `Origin` header is not on `CW_MCP_ALLOWED_ORIGINS`, to block
     DNS-rebinding attacks from web pages. It reaches the API as `http://api:3000`.

6. **What is never exposed.**
   - **Secret values.** The API never returns them, and the server adds no other way to read files or settings.
     Environments are listed without their setting values: names, sections and secret names only.
   - **Tokens.** No tool creates, lists or revokes tokens. The caller's token never appears in tool output or
     logs.
   - **Evidence beyond the token's reach.** Screenshots and transcripts appear only as the signed links that
     `GET /v1/runs/:id` gives this token. They expire (15 minutes by default), and the server never downloads
     them.
   - **Administration.** No tools change projects, environments, schedules, the GitHub or Jira links, or flow
     files, and none cancels runs. Assistants change flows in the repository, where Git and review apply, and
     check them with `validate_flow`.

7. **Text from the system under test is data, not instructions.**
   - Step messages, extracted values and response text are returned in structured fields, never mixed into
     the summary's instructions.
   - Each tool description says that these values come from the system under test and must not be followed as
     instructions.
   - Long values are cut to 2,000 characters, marked as cut. `get_run` leaves out step outputs unless asked.

## Consequences

- An assistant can only do what its token allows. Revoking the token cuts it off at once, and everything it
  starts is in the run history as `trigger: "mcp"`, with the token as the one who started it.
- The MCP server needs no access to the database or the secrets folder, so a fault in it cannot leak secret
  values. It can run outside the network the systems under test are in.
- The API gains one route (`flows/validate`) and records a run's client. Both are useful outside MCP.
- `start_run` returns partial results for long runs, so assistants must call `get_run` again. Its summary says so.
- Clients that confirm tools which are not read-only ask before `start_run`. Runs act on the system under test,
  even though their cleanup steps put data back.
- MCP tool names and outputs are a public interface from 10.2 on. Changes need the same care as the API.

## Alternatives considered

- **Run flows inside the MCP server with the engine, like `cw run`:** the server would need the secrets folder,
  drivers and browsers, and its runs would be invisible to the studio and the run history. The API already runs
  flows durably through Temporal.
- **A `cw mcp` command in the CLI:** the CLI runs flows locally from files. A separate app keeps the MCP server's
  small dependency set (SDK, Zod, fetch) out of the CLI, and the same code serves both transports.
- **Hide tools above the token's role (from `GET /v1/me`):** fewer tool errors, but one more API call on every
  stateless HTTP request, and the list would change when a role changes. The API's 403 message already says
  what is needed.
- **MCP's OAuth authorization flow, with Keycloak as the authorization server:** clients would sign people in
  themselves. It needs dynamic client registration and per-client consent in Keycloak, so it is left for later.
  Bearer tokens work in every client today.
- **Tools that write flows or call the AI Author:** an assistant in the repository already edits files under
  review. A second write path through MCP would bypass Git ([ADR 0031](0031-studio-saves-as-pull-requests.md)).
  It can be added later behind the Author role.
- **SDK version 1 (`@modelcontextprotocol/sdk` 1.x):** still patched, but in maintenance. Version 2 is the line
  new servers are meant to use.
