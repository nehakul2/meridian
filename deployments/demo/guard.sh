#!/bin/sh
# MER-110 devnet guard: the demo stack starts only if HELIUS_DEVNET_URL answers with devnet's
# genesis hash. Every service that reads the chain waits for this to exit 0.
set -eu
DEVNET_GENESIS="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
: "${HELIUS_DEVNET_URL:?HELIUS_DEVNET_URL is required}"
got=$(curl -sS --max-time 20 -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}' "$HELIUS_DEVNET_URL" \
  | sed -n 's/.*"result":"\([1-9A-HJ-NP-Za-km-z]*\)".*/\1/p')
if [ "$got" != "$DEVNET_GENESIS" ]; then
  echo "refusing to start: RPC genesis is '${got:-no answer}', not devnet ($DEVNET_GENESIS)" >&2
  exit 1
fi
echo "devnet genesis confirmed"
