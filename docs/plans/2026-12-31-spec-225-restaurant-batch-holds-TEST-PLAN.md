# Spec #225A — Restaurant Batch Holds: Test Plan

Date: 2026-12-31
Branch: `feat/225b-customer-unavailable` (worktree `.claude/worktrees/spec-225b`)

## Canonical source

- Spec #225 section A "Restaurant batch holds" — tickets #231 (arrival),
  #232 (hold-aware offer/acceptance), #233 (resolve + guards), #234 (expiry,
  offline/cron), #235 (rider/owner UX), #236 (E2E + docs/ADR)
- Existing automatic batching: `src/lib/automaticBatch.ts`,
  `src/lib/secondOrderOffer.ts`, `src/app/actions/riderActions.server.ts`,
  `src/app/actions/ownerActions.ts`
- Acceptance contract: `supabase/migrations/20261231000001_batching_switch_acceptance.sql`
  (`accept_second_order_batch_v2_core`), switch: `20261231000000_automatic_batching_switch.sql`
- New migrations: `supabase/migrations/20261231040000_restaurant_batch_holds.sql`,
  `20261231040100_restaurant_batch_holds_fixes.sql`,
  `20261231040200_restaurant_batch_holds_trigger_fix.sql`

## Environment / target

- Hosted test Supabase project configured in `.env` / `.env.e2e` (never production).
- Additive migrations `20261231040000`, `20261231040100` and
  `20261231040200` applied via `node scripts/apply_migrations.mjs` (destructive
  migration skipped). `40200` fixes a real trigger-ordering bug found by the
  integration suite (`tuple to be updated was already modified`): expiry
  resolution now runs before the readiness transition update in the BEFORE
  status trigger, and the order-touch expiry trigger is AFTER UPDATE.
- DB clock (`now()`) is the only authority for arrival freshness, readiness
  window, hold expiry, and success-vs-expiry boundary.
- Write risk: additive columns on `orders` (nullable), two new tables, trigger
  `trg_batch_hold_on_order_status_change` and `trg_batch_hold_expire_on_order_touch`
  on `orders`, wrappers around pickup/dispatch/pickup-issue/normalizer RPCs.
  Low risk; no destructive statements, no data backfill. Rollback = drop new
  objects and restore `_base` function names (not part of default run).

## Fixtures (exact identifiers / rules)

| Fixture | Values |
|---|---|
| Tenant | `NEXT_PUBLIC_RESTO_ID` tenant resolved from `restaurants` table |
| Restaurant coords | `app_settings` id `'1'` (fallback `'global'`) `resto_lat/resto_lng` |
| Arrival tolerance | 200 m; rider location age ≤ 60 s by DB clock |
| Readiness window | `preparing` with `prep_deadline - 5 min <= now() <= prep_deadline`; or `ready` |
| Stale order | `now() > prep_deadline + 15 min` (or `created_at + 45 min` when no estimate) — refused `stale_order` |
| Hold duration | exactly 5 min: `expires_at = started_at + interval '5 minutes'` |
| Success boundary | both parcels `ready` at `now() < expires_at` → `outcome='succeeded'`; at `now() >= expires_at` → `outcome='expired'` |
| Solo/paired payout fixture | active solo `rider_base_pay=40`, `rider_return_pay=8`, `rider_peak_pay=4`, `rider_earning=52`; candidate pre-hold `rider_earning=null`, base/return/peak null |
| Paired payout after hold accept | active `batch_index=1` base `40` return `0` peak `4` earning `44`; candidate `batch_index=2` base `30` return `0` peak `4` earning `34` (values asserted from server-computed quote, not hand-picked) |
| Expiry restore | candidate `rider_id=null`, `rider_phone=null`, `rider_accepted_at=null`, `batch_id=null`, `batch_index=null`, payouts restored to snapshot; active `batch_id=null`, `batch_index=null`, payouts restored to pre-hold snapshot, `batching_suppressed_at` set |
| E2E fixtures | prefix `E2E BH <suffix>` customer/restaurant-neutral rider `E2E BH Rider <suffix>`; unique phone `97xxxxxxxx`; order scoped with `?q=<suffix>` |

Fixture IDs are generated at runtime by integration/E2E helpers and registered in
suite-scoped cleanup arrays (`createdOrderIds`, `resources.orderIds`,
`resources.riderIds`, `resources.customerPhones`). Every test deletes its own rows:
`deleteOrder` cascades pickup codes/outbox/returns, `batch_holds` rows deleted by
batch/order id, then riders, then customers by phone.

## Steps and pass/fail criteria

### 1. Ticket #231 — arrival recording

| Step | Expected | Result |
|---|---|---|
| Record arrival: assigned rider, fresh DB location within 200 m | `result='recorded'`; `orders.restaurant_arrived_at`, lat/lng set; status unchanged | PASS — integration "records arrival once…" |
| Repeat arrival | `result='existing'`; original timestamp/location unchanged | PASS — same test |
| Wrong rider / not assigned | refused `not_assigned`; no arrival stored | PASS — integration "refuses wrong rider, invalid state, pickup started and location failures" |
| Status not preparing/ready, or pickup started/code closed | refused `invalid_state` / `pickup_started` | PASS — same test |
| Location missing / older than 60 s / >200 m | refused `missing_location` / `stale_location` / `too_far` | PASS — same test |

### 2. Ticket #232 — hold-aware offer + atomic acceptance

| Step | Expected | Result |
|---|---|---|
| Rider arrived + active not suppressed, candidate preparing within 5 min of estimate | offer appears (awaiting arrival/window rules in TS); quote includes hold flag | PASS — integration "offers a hold to an arrived rider…" |
| Accept at pre-hold snapshot | active + candidate both get `batch_id`, `batch_index` 1/2 in stop order, payouts written; `batches.created_by='automatic_batch'` | PASS — same test |
| Both already `ready` at accept | accepted; hold row `outcome='succeeded'`, `resolved_at` set; hold guards not active | PASS — integration "resolves immediately to succeeded…" |
| Arrival missing, suppressed, stale location, too far | refused `not_at_restaurant` / `suppressed` / `stale_location` | PASS — integration "enforces hold-mode refusals…" |
| Status too early / overdue, stale order | refused `invalid_state` / `stale_order` | PASS — same test |
| Switch off (`batching_enabled=false`) | refused `batching_disabled` before any write | PASS — same test + "does not create offers away…" |
| Snapshot tampering (payout/deadline/status/location) | refused `stale_offer` / `stale_location` | PASS — integration "rejects a tampered offer quote…" |

### 3. Ticket #233 — resolution, payout restore, guards

| Step | Expected | Result |
|---|---|---|
| Both parcels ready strictly before expiry | hold `outcome='succeeded'`; payout rows remain as accepted; idempotent repeat | PASS — integration "succeeds when both parcels become ready strictly before expiry…" |
| Second parcel ready at/after expiry (DB clock) | hold `outcome='expired'`; candidate unassigned to pool; active solo payout restored + `batching_suppressed_at` set; batch row deleted | PASS — "expires at the DB-clock boundary…" |
| Cancel candidate during hold | hold `outcome='cancelled'`; active solo restored + suppressed; candidate batch fields cleared | PASS — "cancels the hold when the candidate is cancelled…" |
| Cancel active during hold | hold `outcome='cancelled'`; candidate restored to pre-hold unassigned state; active batch fields cleared | PASS — "cancels the hold when the active order is cancelled…" |
| Pickup verify / owner dispatch / pickup issue during live hold | refused `hold_active`; after resolution (success or expired) allowed per normal rules | PASS — "guards pickup verification, owner dispatch, pickup issue and batch normalization…" |
| Legacy invalid-batch normalizer on live-hold pair | `normalized=false`, no payout recompute, batch untouched | PASS — same test |
| Hold history survives order/batch cleanup | `batch_holds` row remains; no cascade | PASS — "allows normal guard flow after the hold expires…" |

### 4. Ticket #234 — expiry paths

| Step | Expected | Result |
|---|---|---|
| Cron resolver `/api/cron/batch-hold-eligibility` | calls `resolve_expired_batch_holds`, returns resolved count; requires cron auth | PASS — unit `batch-hold-eligibility-route.test.ts` (6 tests) + integration resolver test |
| Lazy expiry on any order write / hold read | expired hold resolved in same transaction; guards allow op after expiry | PASS — integration "allows normal guard flow…" + trigger fix 40200 |
| Rider offline (no client calls) | cron resolves at `expires_at <= now()`; candidate returns to pool | PASS — integration resolver + sweep tests |
| Concurrent expiry + ready transition | exactly one outcome; no double restore; unchanged payouts elsewhere | PASS — integration "resolves expired holds through the resolver RPC…" race case |
| Idempotent resolver re-run | no-op; count 0 | PASS — same test (second resolve returns 0) |
| Sweep resolves expired holds + deduped push to arrived rider only | resolver called; one deduped alert row/push; repeat sweep dedupes | PASS — integration sweep test + unit `batchHoldAlerts.test.ts` (14 tests) |

### 5. Ticket #235 — UX

| Step | Expected | Result |
|---|---|---|
| Riser at restaurant (arrived) sees second-order offer with hold window | offer card shows ready-by time and hold label; accept calls hold RPC | PASS — unit `OrderBroadcast.holdOffer.test.tsx` + integration offer quote |
| Active trip card during live hold | shows hold countdown and "waiting for restaurant" state | PASS — unit `TerminalView.batchHold.test.tsx` + E2E success path |
| After expiry | second parcel removed from rider card; active returns to solo payout display | PASS — unit `TerminalView.batchHold.test.tsx` + E2E expiry path |
| Pickup code entry hidden/disabled during live hold with waiting explanation | no stale pickup attempt possible | PASS — unit `TerminalView.batchHold.test.tsx` + E2E success path |
| Owner order view | shows hold pairing state; dispatch refusal message clear ("waiting for restaurant hold") | PASS — unit `OrderCard.batchHold.test.tsx` (4), `ownerOrdersRead.test.ts`, `ownerActions.test.ts`, E2E success path |
| Targeted hold push | only rider with arrived active order gets offer push; dedupe table prevents repeat push for same pair | PASS — unit `batchHoldAlerts.test.ts` + integration sweep |

### 6. Ticket #236 — E2E + docs

| Step | Expected | Result |
|---|---|---|
| E2E: arrived rider gets preparing candidate offer, accepts, restaurant marks both ready before expiry, pickup succeeds, both delivered | full flow, assert DB outcomes | PASS — `restaurant-batch-hold.spec.ts` success path |
| E2E: expiry path | candidate disappears from rider, active remains solo at restored payout | PASS — `restaurant-batch-hold.spec.ts` expiry path |
| ADR 0005 amendment (D2–D8) + GLOSSARY entries | hold vocabulary recorded; decisions match code | PASS — `docs/adr/0007-restaurant-batch-holds.md` + `GLOSSARY.md` entries |

## Results

Run 2026-12-31 on final working tree (225A files; `next.config.ts` and `tsconfig.json` restored to HEAD):

| Check | Command | Outcome |
|---|---|---|
| Migration apply | `node scripts/apply_migrations.mjs` (additive 40000/40100/40200) | applied and recorded on hosted test DB |
| Integration suite | `npx vitest run --config vitest.integration.config.ts src/tests/integration/orders/restaurant-batch-holds.test.ts` | **16/16 passed** |
| Targeted unit | 10 files (`restaurantBatchHolds`, `automaticBatch.hold`, `secondOrderOffer.hold`, `batchHoldAlerts`, cron route, `ownerActions`, `ownerOrdersRead`, `OrderBroadcast.holdOffer`, `TerminalView.batchHold`, `OrderCard.batchHold`) | **10 files / 184 tests passed** |
| Typecheck | `npm run typecheck` | passed |
| Lint (225A files) | `npx eslint <225A touched files>` | clean (0 errors/warnings) |
| Static gates | `npm run verify:static` | all passed |
| E2E | `npx playwright test src/tests/e2e/restaurant-batch-hold.spec.ts` against local production build (`next build` + `next start`) | **2/2 passed (40.5s)** |

Final E2E run notes: local `next dev --webpack` on this 4 GB machine restarted at
Next's heap threshold mid-test; the spec was verified against the production
build instead (same artifact CI tests). E2E fixtures clean up `batch_holds` and
`batch_hold_offer_alerts` plus orders/riders/customers through `resources`.
