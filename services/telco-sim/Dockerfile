# Telco Sim, a stand-in SMS centre (ADR 0045, build plan 9.2). Build from the repository root:
#   docker build -f services/telco-sim/Dockerfile -t chainwright/telco-sim .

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
COPY services/telco-sim services/telco-sim
RUN npx tsc -b services/telco-sim

# ---------- runtime ----------
# Telco Sim has no runtime dependencies: its package.json (for "type": "module") and its compiled code are enough.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/services/telco-sim/package.json services/telco-sim/
COPY --from=build /repo/apps/mcp/package.json apps/mcp/
COPY --from=build /repo/services/telco-sim/dist services/telco-sim/dist
ENV TELCO_SIM_HOST=0.0.0.0
USER node
EXPOSE 8072 2775
HEALTHCHECK --interval=10s --timeout=3s --retries=5   CMD node -e "fetch('http://127.0.0.1:'+(process.env.TELCO_SIM_HTTP_PORT||8072)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "services/telco-sim/dist/main.js"]
