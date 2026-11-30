# Ops agents image (Phase 9). One image, one process per agent (env AGENT). It holds no key:
# CI (npm run check:manifests) fails if this file or a deployment manifest brings key material in.
# Build from the repo root:
#   docker build -f services/agents/Dockerfile -t meridian-agents .
FROM node:24-slim AS build
WORKDIR /repo/services/agents
COPY services/agents/package.json services/agents/package-lock.json ./
RUN npm ci
COPY services/agents/ ./
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /repo
COPY --from=build /repo/services/agents /repo/services/agents
USER node
WORKDIR /repo/services/agents
CMD ["node", "dist/src/main.js"]
