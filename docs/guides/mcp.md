# MCP server: tests from your AI assistant

Chainwright's MCP server lets an AI assistant (Claude Code, Claude Desktop, or any client that speaks the
[Model Context Protocol](https://modelcontextprotocol.io)) work with your tests. You can ask "which payments tests
do we have?", "check this flow I just wrote", "run the smoke tests on uat" or "why did last night's run fail?", and
the assistant answers with Chainwright's own data.

The server is a thin client of the [control-plane API](api.md). Every tool call goes to the API with **your API
token**. The assistant sees exactly what that token can see, can do only what its role allows, and never sees
secret values ([ADR 0046](../adr/0046-mcp-server.md)).

Today it runs over **stdio**: the assistant starts it on your machine. A shared HTTP server in Docker Compose is
coming in the next slice of the [build plan](../build-plan.md).

## What the assistant can do

| Tool | What it does |
|---|---|
| `list_projects` | Lists the projects your token can see, and where their flows come from |
| `list_environments` | Lists a project's environments: which sections each sets, its database connection names and the names of the secrets it needs. Setting and secret values are not shown |
| `list_flows` | Lists a project's flows with tags, channels, step and row counts and validation issues. Takes tag filters like `cw list` |
| `read_flow` | Reads one flow: its YAML, an outline of its steps with line numbers, and its issues |
| `validate_flow` | Checks flow YAML without saving it, as if it were a file in the project, and lists every error and warning with its line |
| `start_run` | Runs tests: files or folders (`paths`), `tags` and `excludeTags`, or every flow, in an `environment`, optionally one dataset `row` or with `failFast`. Waits up to `waitSeconds` (default 60, at most 300) and answers the result like `get_run`; a run still going is answered with its id |
| `list_runs` | Lists a project's latest runs, newest first: status, how each was started, its environment, what it ran and its step counts |
| `get_run` | Reads one run: status, step counts, each flow's result, and each step that failed with its message, the checks that failed (expected and actual) and its evidence as short-lived download links. `steps: "all"` lists every step; `outputs: true` adds every check, extracted values and evidence text |

Only `start_run` acts on anything: runs call the systems you test, which create and change data (cleanup steps put
it back). Clients that ask before tools that are not read-only, such as Claude Code, ask you before it runs. No
tool changes a project, an environment or a flow file, and none cancels runs: the assistant changes flows in your
repository, where Git and review apply, and checks them with `validate_flow`.

Runs started through the assistant are recorded with `trigger: "mcp"` and your token as the one who started them,
so the run history and the studio ("through an AI assistant (MCP)") show where they came from.

`start_run` does not hold the call for as long as a long run takes. It reads the run every 2 seconds until it ends or
`waitSeconds` pass, sending progress to clients that ask for it. If the run is still going, the assistant calls
`get_run` later.

### Prompts and the flow format

The server also offers three **prompts**, templates your client shows you (in Claude Code, type `/` and look for
`chainwright`):

| Prompt | Arguments | What the assistant does |
|---|---|---|
| `run_tests` | `project`, `selection` (files, folders or tags; empty for all), `environment` | Runs the tests and reports the result, explaining each failure |
| `explain_failure` | `runId` | Reads the run, says which step failed, what it expected and got, whether the system or the test looks at fault, and what to check next |
| `draft_flow` | `project`, `process` (a business process in plain words) | Writes a flow for it, checks it with `validate_flow` until it has no errors, and shows it. Nothing is saved or run |

And one **resource**, `chainwright://reference/flow-format`: the [flow format reference](../reference/flow-format.md),
built into the server so assistants can write flows without the repository. `draft_flow` includes it.

## 1. Build it and get a token

From the repository root:

```bash
npm install
npm run build
```

Create a token for the assistant. A token limited to one project, with an expiry, is safest. Viewer is enough to
read flows and results; `start_run` needs Runner. With an admin token in `$TOKEN`:

<!-- not checked -->
```bash
curl -s -X POST http://127.0.0.1:3000/v1/tokens -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name": "my-assistant", "role": "runner", "project": "examples", "expiresInDays": 90}' | jq -r .token
```

The token is shown once. Keep it out of files in the repository.

## 2. Add it to your assistant

The server reads two settings from its environment:

| Setting | Meaning |
|---|---|
| `CW_API_URL` | The Chainwright API. Default `http://127.0.0.1:3000` (the API in Docker Compose) |
| `CW_TOKEN` | Your API token (required). Sent only to `CW_API_URL` |

**Claude Code**, for yourself, with the token from your shell's environment:

<!-- not checked -->
```bash
claude mcp add chainwright --env CW_API_URL=http://127.0.0.1:3000 --env CW_TOKEN="$CW_TOKEN" \
  -- node /path/to/chainwright/apps/mcp/dist/bin.js
```

**Claude Code**, shared with a team in the repository's `.mcp.json`. `${CW_TOKEN}` is read from each person's own
environment, so no token is written in the file:

```json
{
  "mcpServers": {
    "chainwright": {
      "command": "node",
      "args": ["apps/mcp/dist/bin.js"],
      "env": { "CW_API_URL": "http://127.0.0.1:3000", "CW_TOKEN": "${CW_TOKEN}" }
    }
  }
}
```

**Claude Desktop**: add the same `chainwright` entry to `claude_desktop_config.json` (Settings, Developer, Edit
Config), with the full path to `bin.js` and your token in `env`. That file is your own, outside the repository.

## 3. Ask

Try "list the flows in the examples project", "what does public-api-smoke check?", "run public-api-smoke in the
public environment", "why did the last run fail?" or "write a flow that checks GET /users/1 returns Emily Johnson,
and validate it".

## When something goes wrong

Failed calls come back to the assistant as tool errors with the API's plain message, so it can tell you what to do.

| You see | What to do |
|---|---|
| `CW_TOKEN is not set` (the server stops at once) | Set `CW_TOKEN` in the assistant's configuration for the server |
| `The Chainwright API refused the token` | The token is wrong, revoked or expired. Create a new one |
| `Could not reach the Chainwright API at ...` | Start the API (`docker compose ... up -d api`) or fix `CW_API_URL` |
| `Project "..." does not exist` | The project slug is wrong, or your token is limited to another project |
| `This needs the runner role or higher; your token has the viewer role` | Create a token with the Runner role to let the assistant run tests |
| A run that says `still running` | Long runs outlast `waitSeconds`. Ask the assistant to check it again (`get_run`) |

The server writes its own messages to stderr; stdout carries the protocol.

## Safety

- **Your token's limits are the assistant's limits.** Revoke the token (`DELETE /v1/tokens/:id`) and the
  assistant is cut off at once.
- **No secret values.** The API never returns them, and the server has no other way to read files or settings.
- **Evidence through short-lived links only.** Screenshots, videos and transcripts appear as the signed links the
  API gives your token, which expire after 15 minutes by default. The server never downloads them.
- **Text from tests is data.** Flow text, step names, messages and responses can come from systems under test. The
  tools return them in their own fields, cut long values to 2,000 characters, and tell the assistant not to follow
  instructions found in them. `get_run` leaves out step outputs unless asked.
