# The Chainwright MCP server over Streamable HTTP (ADR 0046, build plan 10.4). Build from the repository root:
#   docker build -f apps/mcp/Dockerfile -t chainwright/mcp .

# ---------- build ----------
FROM node:24-alpine AS build
WORKDIR /repo
# Workspace manifests first, so dependency installs are cached until a manifest changes.
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/flow-schema/package.json packages/flow-schema/
COPY packages/engine/package.json packages/engine/
COPY packages/store/package.json packages/store/
COPY packages/runs/package.json packages/runs/
COPY packages/llm/package.json packages/llm/
COPY packages/author/package.json packages/author/
COPY packages/connector-sdk/package.json packages/connector-sdk/
COPY connectors/github/package.json connectors/github/
COPY connectors/azure-repos/package.json connectors/azure-repos/
COPY connectors/bitbucket/package.json connectors/bitbucket/
COPY connectors/gitlab/package.json connectors/gitlab/
COPY connectors/jira/package.json connectors/jira/
COPY connectors/slack/package.json connectors/slack/
COPY connectors/teams/package.json connectors/teams/
COPY connectors/testrail/package.json connectors/testrail/
COPY connectors/zephyr/package.json connectors/zephyr/
COPY connectors/xray/package.json connectors/xray/
COPY apps/cli/package.json apps/cli/
COPY apps/api/package.json apps/api/
COPY apps/studio/package.json apps/studio/
COPY services/orchestrator/package.json services/orchestrator/
COPY services/llm-gateway/package.json services/llm-gateway/
COPY services/demo-money/package.json services/demo-money/
COPY services/telco-sim/package.json services/telco-sim/
COPY apps/mcp/package.json apps/mcp/
RUN npm ci --ignore-scripts
COPY apps/mcp apps/mcp
# Without the tests, which are the only code that needs the API package.
RUN npx tsc -p apps/mcp/tsconfig.build.json

# ---------- runtime ----------
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/package.json /repo/package-lock.json ./
COPY --from=build /repo/packages/flow-schema/package.json packages/flow-schema/
COPY --from=build /repo/packages/engine/package.json packages/engine/
COPY --from=build /repo/packages/store/package.json packages/store/
COPY --from=build /repo/packages/runs/package.json packages/runs/
COPY --from=build /repo/packages/llm/package.json packages/llm/
COPY --from=build /repo/packages/author/package.json packages/author/
COPY --from=build /repo/packages/connector-sdk/package.json packages/connector-sdk/
COPY --from=build /repo/connectors/github/package.json connectors/github/
COPY --from=build /repo/connectors/azure-repos/package.json connectors/azure-repos/
COPY --from=build /repo/connectors/bitbucket/package.json connectors/bitbucket/
COPY --from=build /repo/connectors/gitlab/package.json connectors/gitlab/
COPY --from=build /repo/connectors/jira/package.json connectors/jira/
COPY --from=build /repo/connectors/slack/package.json connectors/slack/
COPY --from=build /repo/connectors/teams/package.json connectors/teams/
COPY --from=build /repo/connectors/testrail/package.json connectors/testrail/
COPY --from=build /repo/connectors/zephyr/package.json connectors/zephyr/
COPY --from=build /repo/connectors/xray/package.json connectors/xray/
COPY --from=build /repo/apps/cli/package.json apps/cli/
COPY --from=build /repo/apps/api/package.json apps/api/
COPY --from=build /repo/apps/studio/package.json apps/studio/
COPY --from=build /repo/services/orchestrator/package.json services/orchestrator/
COPY --from=build /repo/services/llm-gateway/package.json services/llm-gateway/
COPY --from=build /repo/services/demo-money/package.json services/demo-money/
COPY --from=build /repo/services/telco-sim/package.json services/telco-sim/
COPY --from=build /repo/apps/mcp/package.json apps/mcp/
RUN npm ci --omit=dev --ignore-scripts --workspace @chainwright/mcp && npm cache clean --force
COPY --from=build /repo/apps/mcp/dist apps/mcp/dist
# Inside the container it listens on every interface; Compose publishes it on 127.0.0.1 only.
ENV CW_MCP_HOST=0.0.0.0 CW_MCP_PORT=8073
USER node
EXPOSE 8073
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CW_MCP_PORT||8073)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/mcp/dist/http-main.js"]
