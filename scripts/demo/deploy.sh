#!/usr/bin/env bash
# MER-112: set up, deploy and look after the public demo server (deployments/demo) over SSH.
# Run it from a clone of main on your laptop, never from the devnet ops checkout. Nothing here
# reads or copies a key from .devnet: the server holds no keys (MER-110).
#
#   scripts/demo/deploy.sh setup    HOST          first time: Docker, firewall, swap, deploy key
#   scripts/demo/deploy.sh secrets  HOST          prompts for the Helius URL and Hermes key (hidden)
#   scripts/demo/deploy.sh deploy   HOST [REF]    build and start REF (default main), wait until healthy
#   scripts/demo/deploy.sh status   HOST          deployments/demo/status.sh on the server
#   scripts/demo/deploy.sh logs     HOST [SVC]    last 200 log lines (all services, or one)
#   scripts/demo/deploy.sh rollback HOST          redeploy the previous successful ref
#   scripts/demo/deploy.sh down     HOST          stop the stack (data volumes are kept)
#
# HOST is an SSH target such as root@203.0.113.7. DEMO_REPO overrides the clone URL.
set -euo pipefail

DIR="${DEMO_DIR:-/opt/meridian}"   # DEMO_DIR: tests only
REPO="${DEMO_REPO:-git@github.com:nehakul2/meridian.git}"
WAIT_S="${DEMO_WAIT_S:-900}"

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "deploy.sh: $*" >&2; exit 1; }

cmd="${1:-}"; host="${2:-}"
[ -n "$cmd" ] && [ -n "$host" ] || usage
[[ "$host" =~ ^[A-Za-z0-9._@:-]+$ ]] || die "HOST must look like user@203.0.113.7"

# Runs a bash script (stdin) on the server. The script travels over SSH's stdin, so values in it
# (secrets included) never appear in a process list or in shell history.
remote() { ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes "$host" "bash -s"; }

case "$cmd" in
setup)
  remote <<EOF
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq docker.io docker-compose-v2 git curl ufw >/dev/null
systemctl enable --now docker
# Builds (Next export, eight images) want more than 4 GB at peak.
if [ ! -f /swapfile ]; then fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab; fi
ufw allow 22/tcp >/dev/null && ufw allow 80/tcp >/dev/null && ufw allow 443 >/dev/null && ufw --force enable >/dev/null
mkdir -p $DIR
# Read-only deploy key for the private repo. Its public half goes into GitHub, nothing else.
[ -f ~/.ssh/meridian_deploy ] || ssh-keygen -q -t ed25519 -N '' -C meridian-demo-deploy -f ~/.ssh/meridian_deploy
ssh-keyscan -t ed25519 github.com >> ~/.ssh/known_hosts 2>/dev/null
sort -u -o ~/.ssh/known_hosts ~/.ssh/known_hosts
echo
echo "Server ready. Add this public key as a read-only deploy key on the repo"
echo "(GitHub > nehakul2/meridian > Settings > Deploy keys > Add deploy key, leave write access off):"
echo
cat ~/.ssh/meridian_deploy.pub
EOF
  ;;

secrets)
  # Prompts locally with echo off; values go to the server's .env (mode 600) and nowhere else.
  read -rsp "Helius devnet RPC URL (https://devnet.helius-rpc.com/?api-key=...): " helius; echo >&2
  read -rsp "Pyth Hermes API key: " hermes; echo >&2
  [[ "$helius" =~ ^https:// ]] || die "the Helius URL must start with https://"
  [[ "$helius" =~ [Mm]ain-?[Nn]et ]] && die "that URL names mainnet; the demo is devnet only"
  [[ "$helius$hermes" =~ [[:space:]\'\"\\] ]] && die "unexpected quote, backslash or space in a value"
  [ -n "$hermes" ] || die "the Hermes key is empty"
  remote <<EOF
set -euo pipefail
umask 077
env_file=$DIR/deployments/demo/.env
mkdir -p "\$(dirname "\$env_file")"
touch "\$env_file"
get() { sed -n "s/^\$1=//p" "\$env_file" | tail -1; }
put() { grep -v "^\$1=" "\$env_file" > "\$env_file.tmp" || true; printf '%s=%s\n' "\$1" "\$2" >> "\$env_file.tmp"; mv "\$env_file.tmp" "\$env_file"; }
ip=\$(curl -4 -fsS --max-time 10 https://api.ipify.org || hostname -I | awk '{print \$1}')
[ -n "\$(get DEMO_HOST)" ] || put DEMO_HOST "meridian-\$(echo "\$ip" | tr . -).sslip.io"
[ -n "\$(get JWT_SECRET)" ] || put JWT_SECRET "\$(openssl rand -hex 32)"
[ -n "\$(get PG_PASSWORD)" ] || put PG_PASSWORD "\$(openssl rand -hex 16)"
put HELIUS_DEVNET_URL '$helius'
put HERMES_API_KEY '$hermes'
chmod 600 "\$env_file"
echo "Secrets saved on the server. Demo address: https://\$(get DEMO_HOST)"
EOF
  ;;

deploy)
  ref="${3:-main}"
  [[ "$ref" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || die "REF must be a branch, tag or commit"
  remote <<EOF
set -euo pipefail
export GIT_SSH_COMMAND="ssh -i ~/.ssh/meridian_deploy -o IdentitiesOnly=yes"
# First deploy: clone beside, then merge in (the secrets step may already have written .env here).
if [ ! -d $DIR/.git ]; then rm -rf $DIR.tmp; git clone -q $REPO $DIR.tmp; mkdir -p $DIR; cp -a $DIR.tmp/. $DIR/; rm -rf $DIR.tmp; fi
cd $DIR
[ -f deployments/demo/.env ] || { echo "No secrets yet: run scripts/demo/deploy.sh secrets first" >&2; exit 1; }
git fetch -q origin '+refs/heads/*:refs/remotes/origin/*' --tags
sha=\$(git rev-parse --verify -q "origin/$ref^{commit}" || git rev-parse --verify "$ref^{commit}")
git checkout -q --detach "\$sha"
echo "Deploying \$(git log -1 --format='%h %s')"
cd deployments/demo
docker compose up -d --build --remove-orphans
for i in \$(seq 1 $((WAIT_S / 15))); do
  if sh status.sh >/tmp/demo-status 2>&1; then cat /tmp/demo-status; echo "\$sha" >> $DIR/.deploys; exit 0; fi
  sleep 15
done
cat /tmp/demo-status
echo "Not healthy after ${WAIT_S}s. Logs: scripts/demo/deploy.sh logs HOST" >&2
exit 1
EOF
  ;;

status)
  remote <<EOF
cd $DIR/deployments/demo && sh status.sh
EOF
  ;;

logs)
  svc="${3:-}"
  [[ "$svc" =~ ^[a-z-]*$ ]] || die "unknown service"
  remote <<EOF
cd $DIR/deployments/demo && docker compose logs --no-color --tail 200 $svc
EOF
  ;;

rollback)
  prev=$(remote <<EOF
cur=\$(git -C $DIR rev-parse HEAD 2>/dev/null || true)
[ -f $DIR/.deploys ] && grep -vx "\$cur" $DIR/.deploys | tail -1 || true
EOF
)
  [ -n "$prev" ] || die "no earlier successful deploy on record"
  echo "Rolling back to $prev"
  exec "$0" deploy "$host" "$prev"
  ;;

down)
  remote <<EOF
cd $DIR/deployments/demo && docker compose down
EOF
  ;;

*) usage ;;
esac
