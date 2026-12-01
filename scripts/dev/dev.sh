#!/usr/bin/env bash
# MER-01 `make dev`: the whole stack on this machine, against a local validator.
#
#   make dev        start (or restart) everything; prints the URLs and the demo wallet
#   make dev-stop   stop everything make dev started
#   make dev-fund WALLET=<pubkey>   10 SOL and 1,000 test USDC to a wallet
#
# Local only, and kept apart from anything else on the machine:
#   - its own ports (Postgres 55432, Redis 56379, validator 18899, API 18080, Tx Builder 18081,
#     gateway 18082, app 3100), so a Postgres, Redis or service you already run is not touched;
#   - its own folder (.localnet/), its own keys, never .devnet/ or deployments/devnet.json;
#   - bootstrap refuses any RPC that is not a validator on a loopback host.
# Every start resets the local chain, database and Redis, so the stack always matches.
#
# Needs: Node 22+, solana-test-validator (Agave 2.3.13), target/deploy/meridian.so (make build),
# and either Docker or the postgres + redis-server binaries.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEV_DIR="${DEV_DIR:-$ROOT/.localnet}"
PG_PORT="${DEV_PG_PORT:-55432}"
REDIS_PORT="${DEV_REDIS_PORT:-56379}"
RPC_PORT="${DEV_RPC_PORT:-18899}"
API_PORT="${DEV_API_PORT:-18080}"
TXB_PORT="${DEV_TXB_PORT:-18081}"
WS_PORT="${DEV_WS_PORT:-18082}"
APP_PORT="${DEV_APP_PORT:-3100}"
VALIDATOR="${DEV_VALIDATOR:-solana-test-validator}"
PROGRAM_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$ROOT/programs/meridian/idl/meridian.json','utf8')).address)")"
LOGS="$DEV_DIR/logs"
PIDS="$DEV_DIR/pids"
COMPOSE=(docker compose -f "$ROOT/scripts/dev/compose.yml" -p meridian-dev)

say() { printf '\033[1m[dev]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[dev]\033[0m %s\n' "$*" >&2; exit 1; }

infra_mode() {
  if [ -n "${DEV_INFRA:-}" ]; then echo "$DEV_INFRA"; return; fi
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo docker; else echo local; fi
}

pg_bin() {
  if command -v pg_ctl >/dev/null 2>&1; then dirname "$(command -v pg_ctl)"; return; fi
  for d in /usr/lib/postgresql/*/bin /opt/homebrew/opt/postgresql@16/bin /usr/local/opt/postgresql@16/bin; do
    [ -x "$d/pg_ctl" ] && { echo "$d"; return; }
  done
  return 1
}

# Runs a postgres binary; as the postgres user when we are root (initdb refuses root).
pg_run() {
  local bin; bin="$(pg_bin)"
  if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$bin/$1" "${@:2}"; else "$bin/$1" "${@:2}"; fi
}

stop_all() {
  if [ -d "$PIDS" ]; then
    for f in "$PIDS"/*.pid; do
      [ -e "$f" ] || continue
      pid="$(cat "$f")"
      kill "$pid" 2>/dev/null || true
      rm -f "$f"
    done
  fi
  if [ "$(infra_mode)" = docker ]; then
    "${COMPOSE[@]}" down -v >/dev/null 2>&1 || true
  else
    [ -d "$DEV_DIR/pg" ] && pg_run pg_ctl -D "$DEV_DIR/pg" -m fast stop >/dev/null 2>&1 || true
    redis-cli -p "$REDIS_PORT" shutdown nosave >/dev/null 2>&1 || true
  fi
}

start_bg() { # name, dir, command...
  local name="$1" dir="$2"; shift 2
  (cd "$dir" && set -a && . "$DEV_DIR/env" && set +a && exec "$@") >"$LOGS/$name.log" 2>&1 &
  echo $! >"$PIDS/$name.pid"
}

port_open() { node -e "require('net').connect($1,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"; }

wait_for() { # description, command...
  local what="$1"; shift
  for _ in $(seq 1 120); do "$@" >/dev/null 2>&1 && return 0; sleep 0.5; done
  die "$what did not come up (logs in $LOGS)"
}

case "${1:-start}" in
  stop)
    stop_all
    say "stopped"
    exit 0
    ;;
  fund)
    [ -n "${2:-}" ] || die "usage: make dev-fund WALLET=<pubkey>"
    cd "$ROOT/scripts" && DEV_DIR="$DEV_DIR" DEV_RPC_URL="http://127.0.0.1:$RPC_PORT" node dist/scripts/dev/bootstrap.js fund "$2"
    exit 0
    ;;
  start) ;;
  *) die "usage: dev.sh start | stop | fund <WALLET>" ;;
esac

command -v "$VALIDATOR" >/dev/null 2>&1 || die "$VALIDATOR not found: install Agave 2.3.13 (see README Quick start) or set DEV_VALIDATOR"
[ -f "$ROOT/target/deploy/meridian.so" ] || die "target/deploy/meridian.so not found: run make build"

stop_all
mkdir -p "$DEV_DIR/keys" "$LOGS" "$PIDS"
chmod 700 "$DEV_DIR/keys"

# ---- Postgres and Redis ----
if [ "$(infra_mode)" = docker ]; then
  say "Postgres :$PG_PORT and Redis :$REDIS_PORT (docker compose project meridian-dev)"
  DEV_PG_PORT="$PG_PORT" DEV_REDIS_PORT="$REDIS_PORT" "${COMPOSE[@]}" up -d --wait >/dev/null
else
  pg_bin >/dev/null || die "neither Docker nor the Postgres binaries were found"
  command -v redis-server >/dev/null 2>&1 || die "neither Docker nor redis-server was found"
  say "Postgres :$PG_PORT and Redis :$REDIS_PORT (local binaries, data in $DEV_DIR)"
  rm -rf "$DEV_DIR/pg"
  mkdir -p "$DEV_DIR/pg"
  [ "$(id -u)" = 0 ] && chown postgres "$DEV_DIR/pg"
  pg_run initdb -D "$DEV_DIR/pg" -U postgres --auth=trust >/dev/null
  pg_run pg_ctl -D "$DEV_DIR/pg" -o "-p $PG_PORT -k /tmp -c listen_addresses=127.0.0.1" -l "$DEV_DIR/pg/server.log" -w start >/dev/null
  redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --save "" --appendonly no --daemonize yes --logfile "$LOGS/redis.log"
fi
if [ "$(infra_mode)" != docker ]; then
  wait_for "Postgres" pg_run pg_isready -h 127.0.0.1 -p "$PG_PORT"
  pg_run createdb -h 127.0.0.1 -p "$PG_PORT" -U postgres meridian
fi
wait_for "Redis" port_open "$REDIS_PORT"

# ---- local validator with the program preloaded ----
[ -f "$DEV_DIR/keys/deployer.json" ] || node -e "
  const { Keypair } = require('$ROOT/scripts/node_modules/@solana/web3.js');
  require('fs').writeFileSync('$DEV_DIR/keys/deployer.json', JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });"
DEPLOYER="$(node -e "
  const { Keypair } = require('$ROOT/scripts/node_modules/@solana/web3.js');
  console.log(Keypair.fromSecretKey(Uint8Array.from(require('$DEV_DIR/keys/deployer.json'))).publicKey.toBase58());")"
CLONE=()
if [ "${DEV_CLONE_PYTH:-0}" = 1 ]; then
  # Pyth receiver and Wormhole core from devnet (read only), for record_close on the local chain.
  CLONE=(--url https://api.devnet.solana.com --clone-upgradeable-program rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
         --clone-upgradeable-program HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ)
fi
say "validator :$RPC_PORT, program $PROGRAM_ID"
(exec "$VALIDATOR" --reset --quiet --ledger "$DEV_DIR/ledger" --bind-address 127.0.0.1 \
  --rpc-port "$RPC_PORT" --faucet-port "$((RPC_PORT + 1001))" --gossip-port "$((RPC_PORT + 1002))" \
  --dynamic-port-range "$((RPC_PORT + 1010))-$((RPC_PORT + 1040))" \
  --upgradeable-program "$PROGRAM_ID" "$ROOT/target/deploy/meridian.so" "$DEPLOYER" ${CLONE[@]+"${CLONE[@]}"}) >"$LOGS/validator.log" 2>&1 &
echo $! >"$PIDS/validator.pid"
wait_for "the validator" curl -sf -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "http://127.0.0.1:$RPC_PORT"

# ---- build what runs ----
for d in scripts services/automation services/indexer services/pg-writer services/api services/txb services/ws app; do
  [ -d "$ROOT/$d/node_modules" ] || { say "npm ci in $d"; (cd "$ROOT/$d" && npm ci --silent --no-audit --no-fund); }
done
for d in scripts services/automation services/indexer services/pg-writer services/api services/txb services/ws; do
  (cd "$ROOT/$d" && npm run --silent build) || die "build failed in $d"
done

# ---- chain state, then the database ----
say "bootstrap: Config, test USDC, demo ticker-day"
(cd "$ROOT/scripts" && DEV_DIR="$DEV_DIR" DEV_RPC_URL="http://127.0.0.1:$RPC_PORT" \
  DEV_PORTS="{\"pg\":$PG_PORT,\"redis\":$REDIS_PORT,\"rpc\":$RPC_PORT,\"api\":$API_PORT,\"txb\":$TXB_PORT,\"ws\":$WS_PORT,\"app\":$APP_PORT}" \
  node dist/scripts/dev/bootstrap.js init)
(cd "$ROOT/services/automation" && set -a && . "$DEV_DIR/env" && set +a \
  && node dist/src/main.js migrate >/dev/null \
  && node dist/src/main.js calendar-load "$(date -u +%Y)" >/dev/null \
  && node dist/src/main.js tickers-load "$DEV_DIR/tickers.json" >/dev/null)

# ---- services ----
say "services"
start_bg indexer "$ROOT/services/indexer" node dist/indexer/src/main.js
[ -f "$ROOT/services/indexer/dist/indexer/src/balances.js" ] && start_bg balances "$ROOT/services/indexer" node dist/indexer/src/balances.js
[ -n "${HERMES_API_KEY:-}" ] && start_bg prices "$ROOT/services/indexer" node dist/indexer/src/prices.js
start_bg pg-writer "$ROOT/services/pg-writer" node dist/pg-writer/src/main.js
start_bg api "$ROOT/services/api" env PORT="$API_PORT" node dist/api/src/main.js
start_bg txb "$ROOT/services/txb" env PORT="$TXB_PORT" node dist/txb/src/main.js
start_bg ws "$ROOT/services/ws" env PORT="$WS_PORT" node dist/ws/src/main.js
[ "${DEV_APP:-1}" = 1 ] && start_bg app "$ROOT/app" "$ROOT/app/node_modules/.bin/next" dev -p "$APP_PORT"
wait_for "the API" curl -sf "http://127.0.0.1:$API_PORT/v1/health"
wait_for "the Tx Builder" port_open "$TXB_PORT"
wait_for "the gateway" curl -sf "http://127.0.0.1:$WS_PORT/healthz"

DEMO="$(node -e "
  const { Keypair } = require('$ROOT/scripts/node_modules/@solana/web3.js');
  console.log(Keypair.fromSecretKey(Uint8Array.from(require('$DEV_DIR/keys/demo-trader.json'))).publicKey.toBase58());")"
APP_LINE="App          off (DEV_APP=0)"
[[ "${DEV_APP:-1}" == "1" ]] && APP_LINE="App          http://localhost:$APP_PORT   (point your wallet at http://127.0.0.1:$RPC_PORT)"
cat <<EOF

  Local stack is up (logs in ${LOGS#$ROOT/}, stop with make dev-stop)

  $APP_LINE
  REST API     http://127.0.0.1:$API_PORT/v1/tickers
  Tx Builder   http://127.0.0.1:$TXB_PORT
  WebSocket    ws://127.0.0.1:$WS_PORT
  Validator    http://127.0.0.1:$RPC_PORT
  Postgres     postgres://postgres:postgres@127.0.0.1:$PG_PORT/meridian
  Redis        redis://127.0.0.1:$REDIS_PORT

  Demo trader  $DEMO (10 SOL, 1,000 USDC; keypair ${DEV_DIR#$ROOT/}/keys/demo-trader.json)
  Fund yours   make dev-fund WALLET=<pubkey>
EOF
