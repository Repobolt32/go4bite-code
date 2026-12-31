# Spec #225 workstream C — Owner debt adjustments — TEST-PLAN

Date: 2026-12-31
Branch: `feat/225c-debt-adjustments` (base integration branch `feat/225-226-rider-handoff` at `e618f05`)
Tickets: #243, #244, #245

## Canonical source

- Spec #225 (GitHub) section "C. Owner repayments and debt adjustments" and scenario table "Scenario acceptance — owner debt adjustments".
- Tickets #243 (repayment/waiver, authoritative balance, reservations, concurrency/idempotency, views/eligibility), #244 (additive corrections), #245 (cross-role E2E, ADR amendment, regression sweep).
- Existing authority: `supabase/migrations/20261230000000_rider_settlement_ledger.sql`, `supabase/migrations/20261230000001_rider_settlement_cutover.sql`, `docs/adr/0002-penalty-accounting-cash-paid-carry-forward.md`, `docs/adr/0006-rider-settlement-ledger-and-reservations.md`.
- New migrations (additive, restaurant-neutral): `supabase/migrations/20261231030000_debt_adjustments.sql`, `supabase/migrations/20261231030100_debt_adjustment_limits.sql`.

## Fixtures (hosted **test** DB from `.env`)

All fixtures use unique TAG/phone suffixes; exact UUIDs are generated at runtime per test and tracked in that test's cleanup arrays:
- `createRider` (`name=IT-DEBT-*`, unique `phone`, `total_settled=0`, `outstanding_penalty_debt=0`, `is_online=true`).
- Delivered order fixtures with explicit `rider_earning`/base/return/peak values and `delivered_at=now()`; returned penalty fixtures (`order_returns.status='returned'`, `penalty_amount`, `confirmed_at=now()`).
- Pending/confirmed settlement requests created through the real `reserve_rider_settlement` / `confirm_rider_settlement` RPCs or Server Actions.
- Debt adjustments created through the real owner Server Actions (`recordDebtRepayment`, `recordDebtWaiver`, `recordDebtCorrection`) and the `record_rider_debt_adjustment` RPC.
- Overdue pending return fixture for eligibility: `order_returns.status='pending'`, `created_at` older than return SLA using the database clock.
- Cleanup deletes only fixture IDs. Immutability triggers reject deleting/updating `rider_debt_movements` in normal operation, so test support removes movements through a direct PostgreSQL connection (`SUPABASE_DB_URL`) inside a transaction with `session_replication_role = 'replica'`. E2E teardown removes movements before riders.

## Expected numeric values

| Scenario | Expected result |
| --- | --- |
| ₹928 debt, ₹600 absorbed by confirmed settlement | Balance/`riders.outstanding_penalty_debt` = ₹328; one `settlement_earnings_deduction` movement of ₹600, running balance ₹328 |
| Then ₹100 repayment, then ₹228 waiver | Balance ₹228 then ₹0; history shows 3 distinct movement types with running balances 328/228/0; later settlement with ₹500 earnings deducts ₹0 |
| ₹400 repayment with ₹928 debt and ₹600 pending reservation | Refused with message to confirm or cancel the pending settlement first; balance unchanged ₹928 |
| ₹328 repayment same state | Allowed; balance ₹600; pending request amount/coverage unchanged |
| Confirm pending after ₹328 repayment | ₹600 reserved recovery commits; balance ₹0; no extra deduction from later earnings |
| Cancel pending without payment (debt ₹928) | Full ₹928 becomes adjustable; next adjustment up to ₹928 allowed |
| Zero, negative (repayment/waiver), >2 decimal, invalid, waiver without reason, correction without reason/reference | Refused; no movement row; balance unchanged |
| ₹100 repayment corrected by −₹40 with reason + reference to original entry | Original ₹100 row unchanged; new correction row −₹40 linked to original; balance reduced by ₹40; history distinct |
| Positive correction +₹50 after confirmed settlement | Debt increases ₹50; earlier settlement/payment rows unchanged |
| Negative correction below 0 or into reserved debt | Refused with pending/outstanding message |
| Duplicate request id / retry / double submit | One movement row; duplicate returns original saved entry |
| Two concurrent submissions for remaining adjustable amount | At most remaining adjustable recorded; sum never exceeds debt/reserved floor |
| Unauthenticated / rider posting | Refused; rider read only own balance/history; owner and rider figures/history parity |
| Clearing last debt with overdue pending return | Debt lock clears (`resolveRiderProfileLock` reason debt gone); overdue return lock still blocks offers; online state/orders/returns/earnings/deactivated flag unchanged |
| Browser cross-role journey | Owner records repayment/waiver → rider sees same balance + history → eligibility restoration with overdue restriction → correction shown in both views |

## Write risk

- Hosted **test** Supabase DB only; no production writes.
- Migration is additive: new table/indexes/functions/triggers, one nullable column (`debt_reserved`) on `rider_settlement_requests`, function replacements for reservation/confirmation/read RPCs preserving existing semantics. No destructive statements and no production data changes.
- `confirm_rider_settlement` now commits reserved recovery against current debt (accounting for adjustments made while pending) and writes one immutable deduction movement.
- Tests mutate only fixture rows they create.

## Steps / pass-fail

1. `npm run typecheck`, `npm run lint`, `npm run verify:static` — pass required.
2. Targeted unit tests (debt helper/actions/panel/rider earnings) — pass required.
3. Apply migration to hosted test DB: `node scripts/apply_migrations.mjs` — pass requires migration recorded.
4. `npx vitest run --config vitest.integration.config.ts src/tests/integration/settlement/debt-adjustments.test.ts` — all scenarios pass.
5. Regression integration: settlement suite + penalty/cancellation/refund/eligibility suites — pass required.
6. Browser E2E cross-role spec — pass required (server/browser env available).
7. `npm run verify:spec` — pass required (lint, typecheck, static gates, full unit, build).
8. Cleanup verification query — 0 residual debt movement/rider fixtures from this suite.

## Cleanup

Per-test `afterEach` deletes only fixture rows by tracked IDs/prefix; `deleteRider` removes debt movements and settlement ledger rows before parent rider. Final DB check for `IT-DEBT-%` fixture riders and their movements must be 0.

## Results

Filled 2026-12-31 on integration branch `feat/225-226-rider-handoff` after merging `origin/main` (`cc23591`) and applying the independent-review fixes.

- `npm run lint` — PASS (0 errors; 1 pre-existing warning: `<img>` in `src/components/rider/CustomerUnavailablePanel.tsx:465`).
- `npm run typecheck` — PASS.
- `npm run verify:static` — PASS (all 18 static gates).
- `npm run test` (full unit suite) — PASS: 459 files / 4,413 tests.
- Migrations applied and recorded on the hosted **test** DB: `20261231030000_debt_adjustments.sql`, `20261231030100_debt_adjustment_limits.sql`.
- Hosted integration `src/tests/integration/settlement/debt-adjustments.test.ts` — PASS: 1 file / 13 tests.
- New spec integration suites (`orders/automatic-batching-switch`, `orders/restaurant-batch-holds`, four `customer-unavailable/*`, `settlement/debt-adjustments`) — PASS: 7 files / 64 tests.
- Hosted regression integration — PASS in chunks: `automatic-batch-acceptance`, `cancellation-batch-survivor`, `pickup-issue-recovery`, `legacy-invalid-batch-normalization`, `post-pickup-separation` (5 files / 53 tests); settlement + `orders/whatsapp-outbox` (8 files); `db/order-constraints` re-run after delivery-location fixture update (1 file / 8 tests); `cancel-refund`, `return-pay-batch`, `return-pay-solo`, `rider-handover`, `downstream-rider-payout`, `owner-lifecycle`, `owner-cancel` (7 files / 31 tests); `create-order`, `delivery-charge-rider-payout`, `owner-orders-reads`, `peak-pay`, `per-parcel-pickup-dispatch`, `rapido-lifecycle`, `survivor-metrics-hardening` (7 files / 31 tests).
- Browser E2E against production build (`E2E_WEB_SERVER=prod`) — PASS: 4 specs / 5 tests (`batching-switch` 1, `restaurant-batch-hold` 2, `owner-debt-adjustments` 1, `customer-unavailable` 1; `customer-unavailable` re-run clean after updating its evidence-path regex for the collision-safe upload filename). `next build` passed inside the E2E webServer.
- Cleanup query — `IT-DEBT-%` riders 0, `IT-DEBT-%` debt movements 0, `E2E Debt Rider%` riders 0, their debt movements 0, `IT-HOLD%` orders 0, `IT-BATCH-SWITCH%` orders 0. One pre-existing `IT-CU` order/rider (order `982018da-…`, created earlier) remains and was not touched.
