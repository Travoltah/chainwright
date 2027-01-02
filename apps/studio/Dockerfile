# Chainwright web studio (Next.js). Build from the repository root:
#   docker build -f apps/studio/Dockerfile -t chainwright/studio .

# ---------- build ----------
FROM node:24-alpine AS build
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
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
# The visual builder checks flows in the browser with the flow-schema package, so build it first.
COPY packages/flow-schema packages/flow-schema
RUN npx tsc -b packages/flow-schema
COPY apps/studio apps/studio
RUN cd apps/studio && npx next build

# ---------- runtime ----------
FROM node:24-alpine
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /repo/apps/studio/.next/standalone ./
COPY --from=build /repo/apps/studio/.next/static apps/studio/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"
CMD ["node", "apps/studio/server.js"]
