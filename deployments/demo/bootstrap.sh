#!/bin/sh
# MER-111: one-shot database bootstrap for the demo server, run by the `migrate` service in the
# Automation image (its CLI only: no scheduler, no keys). Idempotent, so it runs on every
# `docker compose up`:
#   1. schema migrations
#   2. trading calendar for this year and next (the API's calendar and phase pages read it)
#   3. tickers from deployments/devnet.json. All of them are inserted so historical TickerDays
#      on the program satisfy the foreign key; only DEMO_TICKERS (default TSLA, the free Pyth
#      plan's ticker) are enabled, which is what the price feeder polls.
# The Indexer then backfills the program's history from devnet on its first start.
set -eu
cli() { node /repo/services/automation/dist/src/main.js "$@"; }
year=$(date -u +%Y)
cli migrate
cli calendar-load "$year"
cli calendar-load "$((year + 1))"
TICKERS="${DEMO_TICKERS:-TSLA}" cli tickers-load /deploy/devnet.json
echo "bootstrap done: tickers enabled ${DEMO_TICKERS:-TSLA}"
