# MER-110: the demo's public entry point. Builds the static app (Next export) with the demo's
# public URLs baked in, then serves it from Caddy, which also proxies /v1/* to the services.
# Build from the repo root: docker build -f deployments/demo/web.Dockerfile --build-arg DEMO_HOST=... .
FROM node:24-slim AS build
WORKDIR /repo/app
COPY app/package.json app/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/shared /repo/services/shared
COPY app/ ./
ARG DEMO_HOST
ARG USDC_MINT
# Public values only: they end up in browser JavaScript. The browser sends trades through the
# public devnet RPC, so the server's Helius key is never in the bundle.
ENV NEXT_PUBLIC_API_URL=https://${DEMO_HOST} \
    NEXT_PUBLIC_TXB_URL=https://${DEMO_HOST} \
    NEXT_PUBLIC_WS_URL=wss://${DEMO_HOST}/v1/ws \
    NEXT_PUBLIC_RPC_URL=https://api.devnet.solana.com \
    NEXT_PUBLIC_CHAIN=solana:devnet \
    NEXT_PUBLIC_EXPLORER_CLUSTER=devnet \
    NEXT_PUBLIC_USDC_MINT=${USDC_MINT} \
    NEXT_PUBLIC_ASSISTANT_ENABLED=0 \
    NEXT_TELEMETRY_DISABLED=1
RUN test -n "$DEMO_HOST" && test -n "$USDC_MINT" && npm run build

FROM caddy:2.10-alpine
COPY --from=build /repo/app/out /srv
COPY deployments/demo/Caddyfile /etc/caddy/Caddyfile
