#!/bin/sh
# MER-111: is the demo up and does it see today's markets? Run on the server from this folder
# (or anywhere with DEMO_HOST set). Prints container states, then reads the public API the way a
# visitor would. Exits non-zero if the API is down or the Indexer has not caught up.
set -u
cd "$(dirname "$0")"
[ -z "${DEMO_HOST:-}" ] && [ -f .env ] && DEMO_HOST=$(sed -n 's/^DEMO_HOST=//p' .env)
: "${DEMO_HOST:?DEMO_HOST is not set and .env has none}"
base="https://$DEMO_HOST"

if command -v docker >/dev/null 2>&1 && [ -f compose.yml ]; then
  docker compose ps -a --format '{{.Service}}\t{{.State}}\t{{.Status}}' 2>/dev/null | sort
  echo
fi

health=$(curl -sS --max-time 10 "$base/v1/health") || { echo "API not reachable at $base"; exit 1; }
echo "health   $health"
tickers=$(curl -sS --max-time 10 "$base/v1/tickers")
echo "TSLA     $(printf '%s' "$tickers" | sed -n 's/.*\({"symbol":"TSLA"[^}]*}\).*/\1/p')"
app=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/")
admin=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/v1/admin/backfill")
echo "app      HTTP $app (want 200)"
echo "admin    HTTP $admin (want 404)"

case "$health" in *'"slot":null'*) echo "Indexer has not processed a slot yet (first start backfills history; give it a few minutes)"; exit 2 ;; esac
[ "$app" = 200 ] && [ "$admin" = 404 ] || exit 3
echo "OK: $base"
