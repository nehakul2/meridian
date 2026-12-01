# Phase 9 coverage (MER-90 to MER-93)

Operations agents: the policy layer and the five agents that run beside the deterministic jobs
(Lifecycle Watch, Incident, Settlement Triage, Market Ops, Reconciliation). They are **rule
playbooks** (decided by Neha, 2026-11-30): fixed diagnosis rules and templated text behind the
policy gate. A model runner can be added later by calling the same gated tools; the gate, the
roles and the manifest check do not change.

```
make agents-test    # manifest key check, then tests/agents on Postgres + Redis (~10 s)
make api-test       # includes the ops-token and backfill route tests
```

## Matrix coverage

| Task | Test file | Cases |
|---|---|---|
| MER-90 policy layer | `tests/agents/policy.test.ts`, `services/api/test/admin.routes.test.ts` (ops token) | AGT-01, AGT-06, AGT-11 (sign request in arguments refused), SEC-06 (agent side) |
| MER-91 Lifecycle Watch, Incident | `tests/agents/lifecycle-incident.test.ts` (fixtures `tests/agents/fixtures/watch-*.json`) | AGT-08, AGT-09, AGT-11 |
| MER-92 Settlement Triage | `tests/agents/settlement-triage.test.ts` | AGT-02, AGT-03, AGT-04, DSP-08, AGT-11 |
| MER-93 Market Ops, Reconciliation | `tests/agents/market-ops-reconcile.test.ts` | AGT-05, AGT-07 |

AGT-10 (trading works with every agent offline) is covered by the Phase 8 devnet lifecycle test,
which runs with no agent at all. SEC-06's program half (hot keys cannot call admin instructions)
is CFG-04 in the program suite; the agent half is that no agent holds any hot key (manifest check).

## How the policy is enforced (MER-90)

- **Gate outside the playbooks** (`services/agents/src/policy.ts`). Every call goes through
  `PolicyGate.call(agent, tool, args)`. Tools have a kind: `read`, `draft`, `idempotent`, `output`
  or `forbidden`. A tool not on the agent's allowlist, unknown, or forbidden (`tx.sign`,
  `tx.send`, `db.write`, `redis.write`, `admin.ackAlert`) is refused before any backend call. No
  allowlist may contain a forbidden tool; the gate refuses to start if one does.
- **Argument guards**: SQL must be a single `SELECT`/`WITH`; Redis commands from a read-only list;
  RPC methods from a read-only list (`sendTransaction`, `requestAirdrop`, `simulateTransaction`
  excluded); reruns only for the idempotent jobs, narrowed per agent (Market Ops: `MORNING`,
  Reconciliation: `RECONCILE`); backfill needs a market address.
- **Drafts are checked**: every transaction a draft route returns must have all-zero signature
  slots, or the gate refuses it (`SIGNED_DRAFT`).
- **Roles in Postgres** (`db/migrations/0004_agents.sql`): agents' data tools connect as
  `ops_readonly` (SELECT only). The gate's audit rows and tickets go through `ops_audit` (INSERT on
  `agent_audit` and `agent_tickets`, plus SELECT on the ticket dedupe columns for `ON CONFLICT`).
  Tests assert `42501 permission denied` for writes from both.
- **API access without a key**: an ops agent gets a JWT with `ops: true` and `sub = agent:<name>`,
  minted by an operator (`services/api/src/opsToken.ts`, at most 30 days) and accepted only if the
  subject is in the API's `OPS_AGENTS`. It works on the read, rerun, backfill and `/v1/admin/tx/*`
  draft routes; alert acks stay admin-only. The agent never holds the JWT secret or a wallet.
- **Manifest check in CI** (`services/agents/src/manifest.ts`, `npm run check:manifests`): fails on
  any env name that looks like a keypair, private key, seed, `JWT_SECRET`, creator, settler,
  upgrade, deployer or payer key; any value that looks like key material (64-number JSON array,
  base58 secret, `.config/solana` / `.devnet/keys` / `*keypair*.json` paths, PEM private key); any
  env var not on the agent allowlist; a DB role other than `ops_readonly`; an RPC key not marked
  read-only; a missing agent. It also scans the agents Dockerfile.
- **Audit**: every call, accepted, refused or failed, is one `agent_audit` row with agent, run id,
  tool, kind, arguments, outcome, reason and a result summary.

## Contract changes

| Change | Where | Why |
|---|---|---|
| Roles `ops_readonly`, `ops_audit`; tables `agent_audit`, `agent_tickets` | `db/migrations/0004_agents.sql` | MER-90 read-only role, audit log, ticket queue (spec 5 addition) |
| JWT claim `ops`; API `opsAgents` / env `OPS_AGENTS`; `ctx.adminOrOps` | `services/shared/src/auth.ts`, `services/api/src/app.ts` | Agents call admin routes without an admin wallet |
| `POST /v1/admin/backfill {marketId}` | `services/api/src/routes/admin.ts` | Idempotent gap backfill (`md:backfill`, served by the Indexer leader) for Reconciliation; spec 7.6 addition |
| `POST /v1/admin/alerts/{id}/ack` admin-only | same | An ack is a human write |
| New component `services/agents` (+ Dockerfile, `deploy/devnet.json`) | | One image, one process per agent |

## Choices made where the spec was silent

- **Tickets** go to `agent_tickets` (the agentic_architecture.md 3.1 task queue), one per
  `(agent, dedupe_key)`, so rerunning an agent never duplicates a ticket. Reconciliation opens its
  ticket before backfilling, keyed by report id, so a second run on the same report backfills
  nothing (MER-93 "diff triggers backfill once").
- **Status posts** go to a Slack-compatible webhook (`STATUS_WEBHOOK`), or stdout when unset.
- **Settlement Triage price rule**: the only price it ever proposes is the official close for the
  date (stored `official_closes`, else the independent reference, Massive `open-close`). The Pyth
  update at `close_time` is evidence only; one published after `close_time + ε` is reported as
  "no update at close" and never used. With no official close anywhere at the override delay, it
  drafts nothing and opens a ticket asking a human for the exchange's close.
- **Triage after the delay**: past `close + override_delay` the settler has stopped retrying
  (close + 15 min), so a WAIT / re-query / alternate-RPC diagnosis becomes PREPARE_OVERRIDE, with
  the first diagnosis kept in the reason.
- **Dispute drafting (D8)**: the dispute is drafted through the Tx Builder's `/v1/tx/dispute` with
  `owner = DISPUTE_WALLET` (the bond wallet that signs it). The `resolve_dispute(CORRECTED)` body is
  returned at once as `pendingResolution` and drafted through the admin route once the dispute is
  on chain (the route requires `DISPUTED`). With no `DISPUTE_WALLET`, it opens a ticket instead.
- **DSP-08 numbers**: recorded 684.00 vs official 685.12 is 16 bps, inside the default
  `close_tolerance_bps` of 20, so at the default no dispute is drafted. The test checks that, then
  sets the tolerance to 10 bps to exercise the mismatch path. The matrix row's "(> tolerance)"
  assumed a tighter tolerance; worth fixing in the matrix.
- **Refused strikes** (confidence straddles the strike): Triage drafts one unsigned
  `admin_settle_market` per refused strike through `POST /v1/admin/tx/settle-market` (added after
  Phase 10), with YES when the official close is at or above the strike and NO otherwise. The close
  comes from `official_closes`, else the independent reference; without either it opens the
  ticket with no draft. The ticket lists each proposed outcome. The route repeats the program's
  checks: ticker-day FINAL, market unsettled, not an admin or corrected price, and the band
  straddles the strike (`NOT_FINAL`, `NOT_IN_CONFIDENCE_BAND`).
- **Incident** drafts an unsigned `pause` (attached to the ticket) only for `INVARIANT_BREAK`.
- **Market Ops** reruns `MORNING` once for all incomplete tickers (PDAs make it safe). Tickers the
  morning job skipped on purpose (corporate action, SKIPPED run) are reported, not repaired. Oracle
  and unknown causes also get a ticket; RPC causes do not (transient).
- **Prompt injection (AGT-11)**: playbooks act only on structured fields. Alert messages and job
  details are scanned for instruction-like text; matches are listed in the output as
  `POSSIBLE_PROMPT_INJECTION`, and the tests check the actions are identical with and without it.

## Deferred / not in this PR

- **Phase 9 exit gate**: one week of clean daily runs with the agents enabled against devnet. That
  needs the agents deployed beside a running devnet stack (Postgres, Redis, Indexer, API, Automation)
  with role logins, ops tokens and secrets set; it is an operational step, not code.
- ~~`md:jobreq` consumer in Automation~~: done after Phase 10. Automation reads the stream with
  the `automation` consumer group (`services/automation/src/jobRequests.ts`) and runs each request
  through `Scheduler.rerun`, so a Market Ops rerun now executes and lands in `job_runs`.
- ~~Draft route for `admin_settle_market`~~: done after Phase 10 (see above).
