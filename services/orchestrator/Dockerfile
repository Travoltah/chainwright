# Chainwright orchestrator worker (Temporal). Build from the repository root:
#   docker build -f services/orchestrator/Dockerfile -t chainwright/orchestrator .
# Debian slim, not Alpine: Temporal's native core is built for glibc.

# ---------- k6, for load test steps on the perf queue (ADR 0063) ----------
# The release archive for the build's architecture, checked against the SHA-256 Grafana publishes. k6 is AGPL-3.0;
# it is run unmodified as a separate program, and its licence is kept in /usr/share/doc/k6.
FROM node:24-bookworm-slim AS k6
ARG TARGETARCH
ADD --checksum=sha256:5a5ecf23529ccf93135bc7e5b0c1cd5126ecf5f2672e22eed1556a0ab74abb87 https://github.com/grafana/k6/releases/download/v2.4.0/k6-v2.4.0-linux-amd64.tar.gz /tmp/k6-amd64.tar.gz
ADD --checksum=sha256:7bb415f59d81ad649a86f6da6b3e1bd2e4e64e84909deef13e9bca70608abccb https://github.com/grafana/k6/releases/download/v2.4.0/k6-v2.4.0-linux-arm64.tar.gz /tmp/k6-arm64.tar.gz
RUN arch="${TARGETARCH:-amd64}" \
  && tar -xzf "/tmp/k6-$arch.tar.gz" -C /tmp \
  && install "/tmp/k6-v2.4.0-linux-$arch/k6" /usr/local/bin/k6 \
  && mkdir -p /usr/share/doc/k6 \
  && (cp /tmp/k6-v2.4.0-linux-$arch/LICENSE* /usr/share/doc/k6/ 2>/dev/null || echo "k6 v2.4.0 is AGPL-3.0: https://github.com/grafana/k6/blob/v2.4.0/LICENSE.md" > /usr/share/doc/k6/LICENSE)

# ---------- build ----------
FROM node:24-bookworm-slim AS build
WORKDIR /repo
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
COPY services services
RUN npx tsc -b services/orchestrator

# ---------- runtime ----------
FROM node:24-bookworm-slim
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
RUN npm ci --omit=dev --ignore-scripts --workspace @chainwright/orchestrator && npm cache clean --force
# Chromium for web steps (the headless build only: servers have no screen) and Playwright's ffmpeg for web.video
# (ADR 0037), with the system libraries they need. A shared folder, so the node user below can start them; the
# browser version follows playwright-core in package-lock.json.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx --no-install playwright-core install --with-deps chromium-headless-shell ffmpeg \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /repo/packages/flow-schema/dist packages/flow-schema/dist
COPY --from=build /repo/packages/engine/dist packages/engine/dist
COPY --from=build /repo/packages/store/dist packages/store/dist
COPY --from=build /repo/packages/runs/dist packages/runs/dist
COPY --from=build /repo/packages/llm/dist packages/llm/dist
COPY --from=build /repo/services/orchestrator/dist services/orchestrator/dist
COPY --from=k6 /usr/local/bin/k6 /usr/local/bin/k6
COPY --from=k6 /usr/share/doc/k6 /usr/share/doc/k6
# Checkouts of linked repositories, shared with the API (ADR 0030); owned by node whichever service mounts it first.
ENV CW_REPOS_DIR=/repos
RUN mkdir -p /repos && chown node:node /repos
USER node
CMD ["node", "services/orchestrator/dist/main.js"]
