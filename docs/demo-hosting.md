# Public demo hosting (Phase 11)

The public demo is one small Linux server running the keyless public tier against **devnet**:
Caddy (HTTPS, one origin), the static app, REST API, Tx Builder, WS gateway, Indexer with its
price and balance feeders, PG Writer, Postgres and Redis. The stack is defined in
[deployments/demo/compose.yml](../deployments/demo/compose.yml).

Automation, the ops agents and every key stay on the devnet ops Mac. The server only watches the
chain, so the markets visitors see are the ones the Mac's Automation creates each trading day. If
the Mac is off, the site still loads but shows no new markets.

```
Browser ──HTTPS──▶ Caddy ── /            static app
                        ├─ /v1/tx/*     Tx Builder (unsigned txs only)
                        ├─ /v1/ws       WS gateway
                        ├─ /v1/admin/*  404
                        └─ /v1/*        REST API
Indexer, PG Writer, Tx Builder ── Helius devnet (key on the server only)
Wallet ── signs and sends ──▶ api.devnet.solana.com
```

## What lives where

| Value | Where | Notes |
|---|---|---|
| `HELIUS_DEVNET_URL`, `HERMES_API_KEY` | `/opt/meridian/deployments/demo/.env` on the server, mode 600 | Typed into `deploy.sh secrets` with echo off, never in the repo, chat or CI |
| `JWT_SECRET`, `PG_PASSWORD` | same file | Generated on the server on the first `secrets` run, kept afterwards |
| `DEMO_HOST` | same file | Defaults to `meridian-<ip-with-dashes>.sslip.io`; edit it for your own domain |
| Program id, USDC mint, vaults | [deployments/demo/public.env](../deployments/demo/public.env) | Public devnet addresses, checked against `deployments/devnet.json` |
| Role keys, mint authority | The Mac's `.devnet/keys` only | Never copied to the server |

## First-time setup

Use a **separate clone of `main`** on your laptop (for example `~/code/meridian-demo`). Don't
use the devnet ops checkout, which stays on `ops/devnet-week`.

1. **Server.** In the Hetzner Cloud console, create a CX22 server (Ubuntu 24.04) with your SSH
   key. Note its IP address.
2. **Prepare it.** This installs Docker, the firewall (22, 80, 443) and 2 GB of swap, and prints
   a deploy key:
   ```sh
   ./scripts/demo/deploy.sh setup root@SERVER_IP
   ```
3. **Deploy key.** Paste the printed public key under GitHub > nehakul2/meridian > Settings >
   Deploy keys > Add deploy key. Leave "Allow write access" off.
4. **Secrets.** You're prompted for the server's Helius devnet URL (a separate free key from the
   Mac's) and the Pyth Hermes key. Nothing is echoed:
   ```sh
   ./scripts/demo/deploy.sh secrets root@SERVER_IP
   ```
5. **Deploy.** The first build takes about 10 minutes. The script waits until `status.sh`
   reports the app up, `/v1/admin` blocked and the Indexer processing slots:
   ```sh
   ./scripts/demo/deploy.sh deploy root@SERVER_IP
   ```

The demo address is printed at steps 4 and 5.

## Day to day

| Task | Command |
|---|---|
| Is it healthy? | `./scripts/demo/deploy.sh status root@SERVER_IP` |
| Redeploy after a merge to main | `./scripts/demo/deploy.sh deploy root@SERVER_IP` |
| Deploy a branch to try it | `./scripts/demo/deploy.sh deploy root@SERVER_IP my-branch` |
| Logs (all, or one service) | `./scripts/demo/deploy.sh logs root@SERVER_IP indexer` |
| Undo the last deploy | `./scripts/demo/deploy.sh rollback root@SERVER_IP` |
| Rotate the Helius or Hermes key | `./scripts/demo/deploy.sh secrets root@SERVER_IP`, then `deploy` |
| Stop it (data kept) | `./scripts/demo/deploy.sh down root@SERVER_IP` |
| Tear it down | Delete the server in the Hetzner console, and the deploy key on GitHub |

On the first start the Indexer backfills the program's whole history from devnet, so the History
page goes back to the 2026-11-28 deploy. Only `TSLA` is enabled for display prices (free Pyth
plan). Set `DEMO_TICKERS=TSLA,QQQ` in the server's `.env` if the Mac starts creating QQQ markets.

## Funding a visitor

Visitors need devnet SOL for fees and Meridian test USDC to trade. Only the ops Mac can mint the
test USDC (the automation payer is the mint authority), so run this there, from the same separate
clone of `main` with `DEVNET_DIR` pointing at the existing `.devnet` folder:

```sh
DEVNET_DIR=~/code/meridian/.devnet make fund-devnet WALLET=<their address>        # 1000 USDC, 0.5 SOL
DEVNET_DIR=~/code/meridian/.devnet make fund-devnet WALLET=<their address> USDC=5000 SOL=1
```

It sends one transaction, never creates or copies a key, and refuses if the key in `DEVNET_DIR`
isn't the recorded mint authority. The site's "How to try it" guide tells visitors to send you
their address. (`make fund-devnet` arrives with MER-113.)

## Safety

- **Devnet only.** `guard.sh` checks the RPC's genesis hash before anything that reads the chain
  starts, and `deploy.sh secrets` refuses a URL that names mainnet.
- **No keys on the server.** No service gets a keypair, an admin signer or an ops token, and
  `.dockerignore` keeps `.devnet`, `keys/`, `.env` and keypair files out of every image.
- **Public link.** Anyone with the address can browse and trade with devnet test money. Nothing
  there is real money.

## Cost

| Item | Monthly |
|---|---|
| Hetzner CX22 (2 vCPU, 4 GB) | about $5 |
| Helius devnet (free key), Pyth free plan, public devnet RPC, sslip.io | $0 |
