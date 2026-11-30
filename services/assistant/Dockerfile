# Trading assistant image (Phase 10, post-v1, behind assistant_enabled). Public-tier caller only:
# it reaches the REST API and Tx Builder over HTTP, holds no signing key and never signs.
# Build from the repo root:
#   docker build -f services/assistant/Dockerfile -t meridian-assistant .
FROM node:24-slim AS build
WORKDIR /repo/services/assistant
COPY services/assistant/package.json services/assistant/package-lock.json ./
RUN npm ci
COPY services/shared /repo/services/shared
COPY services/assistant/ ./
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /repo
COPY --from=build /repo/services/assistant /repo/services/assistant
COPY programs/meridian/idl/meridian.json /repo/programs/meridian/idl/meridian.json
USER node
WORKDIR /repo/services/assistant
CMD ["node", "dist/assistant/src/main.js"]
