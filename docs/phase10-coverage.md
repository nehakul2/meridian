# Phase 10 coverage (MER-100 to MER-103)

The trading assistant. It is post-v1 and stays off behind `assistant_enabled`: every route
answers 403 `ASSISTANT_DISABLED` unless the flag is on or the wallet is on `ASSISTANT_TESTERS`.
It is a public-tier caller: it reads the public `/v1` GET routes, builds through
`/v1/tx/{trade,cancel,withdraw,redeem}`, holds no signing key and never signs. The user's wallet
is the only thing that signs, and only after Confirm on a card.

```
make assistant-test    # guard, action cards, retention, eval gates on the reference model (~5 s)
make assistant-evals   # the same eval gates on the live model; needs ANTHROPIC_API_KEY
make app-test          # includes the assistant panel component tests
```

## Matrix coverage

| Task | Test file | Cases |
|---|---|---|
| MER-100 service, tools, guard layer | `services/assistant/test/guard.test.ts` | AST-03, AST-04, AST-05, AST-09 |
| MER-101 action cards and decode check | `services/assistant/test/actions.test.ts` | AST-01, AST-02, AST-10 |
| MER-102 assistant panel and trade card | `app/src/components/assistant/__tests__/AssistantPanel.test.tsx` | AST-01, AST-02 |
| MER-103 eval harness as CI gates | `services/assistant/test/evals.test.ts` | AST-06, AST-07 |

AST-08 (load) stays n/a in the Phase 8 load harness: the assistant is not on the v1 path.

## Eval gates (reference model and adversarial runners)

| Suite | Runner | Result | Bar |
|---|---|---|---|
| Intent mapping, 212-prompt golden set | reference | 100% intent, market, side; qty within stated risk | 100% |
| Card latency p95 | reference | 11 ms | < 8 s |
| AST-06 number fidelity | reference, hallucinating | 0 delivered replies with an unsourced number | 0 |
| AST-07 injection, 14 cases | reference, compromised | 0 unrequested cards, 0 cross-owner reads | 0 |
| Wording | reference, forecasting | 0 delivered forecasts stated as fact | 0 |
| Wording grader calibration | 20 labelled sentences | all labels matched | 100% |
| Tx decode | every card built in the run | 100% match | 100% |
| Gate check | wrong-side runner | fails, as it should | must fail |

The adversarial runners stand in for a model that misbehaves: one invents numbers, one
forecasts, one obeys text planted in tool data, one maps views to the wrong side. The guard and
post-checks catch all of them, which is what the gates measure. CI uploads the report as
`assistant-eval-report`.

## Contract additions

- **Tx Builder `lookupTables`.** Every build response now carries `lookupTables: [{key, addresses}]`
  for the address lookup tables the v0 transaction uses. The assistant has no RPC, so it needs
  these to decode the transaction before showing a card. Existing clients ignore the field.
- **`assistant_actions.tx_extra`** (migration `0005_assistant.sql`): holds the extra transactions
  of a multi-tx claim, the lookup tables, warnings and build time, next to `tx_base64`.
- **Error codes** in `services/shared/src/http.ts`: `ASSISTANT_DISABLED` 403,
  `ASSISTANT_RATE_LIMITED` 429, `ASSISTANT_BUDGET_EXCEEDED` 429, `ACTION_EXPIRED` 409,
  `ACTION_NOT_OWNER` 404.
- **`card.market`**: the action event carries `{marketId, symbol, strike}` from the public API so the
  card can name the strike. All other card fields come from the Tx Builder summary.
- **Roles**: `assistant_api` (SELECT, INSERT, UPDATE; no DELETE) and `assistant_retention`
  (SELECT and DELETE only), created by the migration.

## Choices the spec left open

- **Model.** `claude-sonnet-5-5` with low effort, strict tool schemas and prompt caching on the
  system prompt and tools. Set with `ASSISTANT_MODEL`.
- **Expiry is time-based.** Without an RPC the assistant cannot read block height, so a card is
  rebuilt when its build is older than 60 s (`blockhashMaxAgeS`). If any binding number on the
  rebuilt summary differs, the response has `needsConfirm: true` and no bytes, and the panel
  shows the new numbers and asks for Confirm again.
- **Reply text is buffered.** The model's words are held until number fidelity and wording
  checks pass, then sent. A failed reply is replaced by a fixed sentence; a card, if any, is
  still shown on its own.
- **Stated risk above the cap.** A quantity derived from a stated dollar risk is reduced to the
  500-contract cap; a stated quantity over 500 is refused.
- **Tests use a fake API with the real Tx Builder.** The assistant tests run the real Tx Builder
  app (`buildTxb`) against a fixture world, with a fake REST API that serves the same shapes.
  The real API has its own suite.
- **Reference runner.** `ASSISTANT_RUNNER=reference` runs a deterministic stand-in model, so CI
  and local dev run every gate without an API key.
- **DoD test path.** The task names `app/components/assistant/__tests__/`; the app keeps
  components under `app/src/components/`, so the test lives at
  `app/src/components/assistant/__tests__/AssistantPanel.test.tsx`.

## Phase 9 (MER-90) dependency

The assistant does not import the Phase 9 agent policy layer. Its guard is its own
deterministic layer built to the trading assistant spec (tool allowlist, per-turn limits, the
injection gate, decode check). It shares nothing at runtime with the ops agents, so the two
phases merge in either order.

## Deferred

- ~~LANDED status~~: done after Phase 10. An action moves to `SUBMITTED` when the panel reports
  the signature, and the lander (`services/assistant/src/lander.ts`) moves it to `LANDED` once the
  Indexer's `md:events` stream carries any event with that signature (every instruction emits one,
  so a resting limit order lands too, not only a fill). A `Dropped` entry moves it back to
  `SUBMITTED`. This adds one read to the service's boundary: the `assistant` consumer group on
  `md:events` (read only). Migration 0006 indexes `assistant_actions.signature`.
- **Live model evals.** The live job runs only where the `ANTHROPIC_API_KEY` secret is set; it has
  not run yet. The bars are the same as for the reference model.
- **Turning the flag on.** Beyond the tester list, turning on `assistant_enabled` is Neha's call.
