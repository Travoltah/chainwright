# MCP server: tests from your AI assistant

Chainwright's MCP server lets an AI assistant (Claude Code, Claude Desktop, or any client that speaks the
[Model Context Protocol](https://modelcontextprotocol.io)) work with your tests. You can ask "which payments tests
do we have?", "show me the cash-out flow" or "check this flow I just wrote", and the assistant answers with
Chainwright's own data.

The server is a thin client of the [control-plane API](api.md). Every tool call goes to the API with **your API
token**. The assistant sees exactly what that token can see, can do only what its role allows, and never sees
secret values ([ADR 0046](../adr/0046-mcp-server.md)).

Today it runs over **stdio**: the assistant starts it on your machine. Starting runs and reading results
(`start_run`, `list_runs`, `get_run`), prompts, and a shared HTTP server in Docker Compose are coming in the next
slices of the [build plan](../build-plan.md).

## What the assistant can do

| Tool | What it does |
|---|---|
| `list_projects` | Lists the projects your token can see, and where their flows come from |
| `list_environments` | Lists a project's environments: which sections each sets, its database connection names and the names of the secrets it needs. Setting and secret values are not shown |
| `list_flows` | Lists a project's flows with tags, channels, step and row counts and validation issues. Takes tag filters like `cw list` |
| `read_flow` | Reads one flow: its YAML, an outline of its steps with line numbers, and its issues |
| `validate_flow` | Checks flow YAML without saving it, as if it were a file in the project, and lists every error and warning with its line |

All five only read. None of them changes a project, an environment or a flow file: the assistant changes flows in
your repository, where Git and review apply, and checks them with `validate_flow`.

## 1. Build it and get a token

From the repository root:

```bash
npm install
npm run build
```

Create a token for the assistant. A token limited to one project, with an expiry, is safest. Viewer is enough for
the tools above; starting runs will need Runner. With an admin token in `$TOKEN`:

<!-- not checked -->
```bash
curl -s -X POST http://127.0.0.1:3000/v1/tokens -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name": "my-assistant", "role": "viewer", "project": "examples", "expiresInDays": 90}' | jq -r .token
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

Try "list the flows in the examples project", "what does public-api-smoke check?" or "write a flow that checks
GET /users/1 returns Leanne Graham, and validate it".

## When something goes wrong

Failed calls come back to the assistant as tool errors with the API's plain message, so it can tell you what to do.

| You see | What to do |
|---|---|
| `CW_TOKEN is not set` (the server stops at once) | Set `CW_TOKEN` in the assistant's configuration for the server |
| `The Chainwright API refused the token` | The token is wrong, revoked or expired. Create a new one |
| `Could not reach the Chainwright API at ...` | Start the API (`docker compose ... up -d api`) or fix `CW_API_URL` |
| `Project "..." does not exist` | The project slug is wrong, or your token is limited to another project |

The server writes its own messages to stderr; stdout carries the protocol.

## Safety

- **Your token's limits are the assistant's limits.** Revoke the token (`DELETE /v1/tokens/:id`) and the
  assistant is cut off at once.
- **No secret values.** The API never returns them, and the server has no other way to read files or settings.
- **Text from tests is data.** Flow text, step names and messages can come from systems under test. The tools
  return them in their own fields, cut long values to 2,000 characters, and tell the assistant not to follow
  instructions found in them.
