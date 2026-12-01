# Meridian developer commands. See README "Quick start".
SOLANA_VERSION := 2.3.13
ANCHOR_VERSION := 0.31.1
PROGRAM_DIR    := programs/meridian
IDL            := $(PROGRAM_DIR)/idl/meridian.json

.PHONY: doctor build idl idl-check test test-quick prop fmt clippy automation-test automation-build data-test api-test app-dev app-test \
	scripts-build scripts-test deploy-devnet lifecycle-devnet release-devnet fund-devnet monitor-test load-test docs-test agents-test assistant-test assistant-evals \
	dev dev-stop dev-fund

doctor:
	@./scripts/doctor.sh $(SOLANA_VERSION) $(ANCHOR_VERSION)

build:
	cd $(PROGRAM_DIR) && cargo build-sbf

idl:
	anchor idl build -p meridian -o $(IDL)

# Fails if the program's IDL differs from the committed one (MER-02 drift check).
idl-check:
	anchor idl build -p meridian -o /tmp/meridian.idl.json
	diff -u $(IDL) /tmp/meridian.idl.json

# Full program suite, including the 10,000-sequence property test.
test: build
	cargo test -p meridian

# Same suite with a 200-sequence property run, for the edit-test loop.
test-quick: build
	PROP_SEQUENCES=200 cargo test -p meridian

# Replay one failing property sequence: make prop SEED=1234
prop: build
	PROP_SEED=$(SEED) cargo test -p meridian --test invariants_prop -- --nocapture

fmt:
	cargo fmt --all -- --check

clippy:
	cargo clippy -p meridian --all-targets

# Automation service (Phase 4). LiteSVM suites need the program built; Postgres suites start a
# local cluster or use TEST_DATABASE_URL.
automation-test: build
	cd services/automation && npm ci && npm run typecheck && npm test

automation-build:
	cd services/automation && npm ci && npm run build

# Indexer and PG Writer (Phase 5): no program build needed, they run on the recorded fixture.
data-test:
	cd services/indexer && npm ci && npm run typecheck && npm test
	cd services/pg-writer && npm ci && npm run typecheck && npm test

# REST API, Tx Builder and WebSocket gateway (Phase 6). The Tx Builder suites execute on LiteSVM.
api-test: build
	cd services/api && npm ci && npm run typecheck && npm test
	cd services/txb && npm ci && npm run typecheck && npm test
	cd services/ws && npm ci && npm run typecheck && npm test

# Local stack (MER-01): validator with the program preloaded, Postgres, Redis, every service and
# the app, on their own ports and in .localnet/ (never devnet). Resets local state on each start.
dev: build
	cd scripts && npm ci --silent --no-audit --no-fund && npm run --silent build
	scripts/dev/dev.sh start

dev-stop:
	scripts/dev/dev.sh stop

dev-fund:
	scripts/dev/dev.sh fund $(WALLET)

# Frontend (Phase 7). app-dev runs the stub backend and the Next dev server; app-test runs
# typecheck, component tests, the static build and the Playwright suite against the stub.
app-dev:
	cd app && npm ci && (npm run stub & npm run dev)

app-test:
	cd app && npm ci && npm run typecheck && npm test && npx next build && npx playwright test e2e/frontend.spec.ts

# Devnet (Phase 8). Devnet only: the scripts check the cluster's genesis hash and refuse
# anything else. Needs DEPLOYER_KEYPAIR (a funded devnet wallet) and PROGRAM_KEYPAIR (the
# keypair for the program id in the IDL); see README "Devnet".
scripts-build:
	cd scripts && npm ci && npm run build

scripts-test: build
	cd scripts && npm ci && npm run typecheck && npm test

deploy-devnet: build scripts-build
	cd scripts && npm run devnet -- deploy

# Run during US market hours: settlement uses a real Pyth equity update at the chosen close.
lifecycle-devnet: scripts-build
	cd scripts && npm run devnet -- lifecycle

# Deploy + lifecycle; on a failed smoke, redeploy the previous binary and open a bug issue.
release-devnet: build scripts-build
	cd scripts && npm run devnet -- release

# Public demo (MER-113): send a visitor's wallet devnet SOL and Meridian test USDC from the
# automation payer (the test USDC mint authority). Run on the ops machine from a separate clone
# of main with DEVNET_DIR pointing at the existing .devnet folder. WALLET=<address> [USDC=1000] [SOL=0.5]
fund-devnet: scripts-build
	cd scripts && npm run devnet -- fund

monitor-test:
	cd services/monitor && npm ci && npm run typecheck && npm test

# Load and scale harness (MER-83). Nightly in CI; LOAD_SCALE=5 for the nightly size.
load-test: build
	for d in tests/load scripts services/automation services/indexer services/pg-writer services/api services/txb services/ws; do (cd $$d && npm ci) || exit 1; done
	cd tests/load && npx vitest run

# Operations agents (Phase 9): manifest key check, then the agent tests on Postgres + Redis.
agents-test:
	cd services/agents && npm ci && npm run typecheck && npm run check:manifests
	cd tests/agents && npm ci && npm run typecheck && npm test

docs-test:
	cd docs && npm ci && npm test

# Trading assistant (Phase 10, post-v1, behind assistant_enabled). Guard, action cards and the
# eval gates on the deterministic reference model; assistant-evals adds the live model when
# ANTHROPIC_API_KEY is set. Needs Postgres and Redis (TEST_DATABASE_URL, TEST_REDIS_URL) or local binaries.
assistant-test:
	cd services/txb && npm ci
	cd services/assistant && npm ci && npm run typecheck && npm test

assistant-evals:
	cd services/txb && npm ci
	cd services/assistant && npm ci && EVAL_LIVE=1 npm run evals
