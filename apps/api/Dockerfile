# Chainwright control-plane API. Build from the repository root:
#   docker build -f apps/api/Dockerfile -t chainwright/api .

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
COPY packages packages
COPY apps apps
# The API's tests use the orchestrator, so the build compiles it; the runtime image does not include it.
COPY services services
COPY connectors connectors
RUN npx tsc -b apps/api

# ---------- runtime ----------
# Debian, not Alpine: the AI Author's explorer starts Playwright's Chromium in this process (ADR 0039), and
# Playwright's browsers do not run on Alpine.
FROM node:24-bookworm-slim
ENV NODE_ENV=production
# Git pulls the repositories that linked projects take their flows from (ADR 0030).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates   && rm -rf /var/lib/apt/lists/*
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
RUN npm ci --omit=dev --ignore-scripts --workspace @chainwright/api && npm cache clean --force
# Headless Chromium for "Explore the real pages" in the studio's Author, with its system libraries. No ffmpeg:
# exploring never records video. A shared folder, so the node user below can start it; the browser version
# follows playwright-core in package-lock.json.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx --no-install playwright-core install --with-deps chromium-headless-shell   && rm -rf /var/lib/apt/lists/*
# The API validates environments with the engine, which uses flow-schema.
COPY --from=build /repo/packages/flow-schema/dist packages/flow-schema/dist
COPY --from=build /repo/packages/engine/dist packages/engine/dist
COPY --from=build /repo/packages/store/dist packages/store/dist
COPY --from=build /repo/packages/runs/dist packages/runs/dist
# The studio's plain-English editor runs the AI Author through the LLM gateway (ADR 0027).
COPY --from=build /repo/packages/llm/dist packages/llm/dist
COPY --from=build /repo/packages/author/dist packages/author/dist
COPY --from=build /repo/packages/connector-sdk/dist packages/connector-sdk/dist
COPY --from=build /repo/connectors/github/dist connectors/github/dist
COPY --from=build /repo/connectors/gitlab/dist connectors/gitlab/dist
COPY --from=build /repo/connectors/bitbucket/dist connectors/bitbucket/dist
COPY --from=build /repo/connectors/azure-repos/dist connectors/azure-repos/dist
COPY --from=build /repo/connectors/jira/dist connectors/jira/dist
COPY --from=build /repo/connectors/slack/dist connectors/slack/dist
COPY --from=build /repo/connectors/teams/dist connectors/teams/dist
COPY --from=build /repo/connectors/testrail/dist connectors/testrail/dist
COPY --from=build /repo/connectors/zephyr/dist connectors/zephyr/dist
COPY --from=build /repo/connectors/xray/dist connectors/xray/dist
COPY --from=build /repo/apps/api/dist apps/api/dist
# Chainwright's process templates, for New test from a template in the studio (ADR 0050).
COPY templates templates
# Projects' flowsPath values are folders inside CW_FLOWS_ROOT; mount your flows here.
ENV CW_FLOWS_ROOT=/flows
# Mirrors and commit checkouts of linked repositories; share this folder with the orchestrator.
ENV CW_REPOS_DIR=/repos
RUN mkdir -p /flows /repos && chown node:node /repos
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CW_API_PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/api/dist/main.js"]
