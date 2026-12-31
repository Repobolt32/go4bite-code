# Spec #219 — Rider settlement correctness — TEST-PLAN

Date: 2026-12-30
Branch: `feat/219-rider-settlement-phase1`

## Canonical source

- Spec #219 (GitHub), tickets #220–#224.
- `docs/adr/0006-rider-settlement-ledger-and-reservations.md`.
- Migrations `supabase/migrations/20261230000000_rider_settlement_ledger.sql`
  and `supabase/migrations/20261230000001_rider_settlement_cutover.sql`.

## Fixtures (integration + browser, hosted **test** DB from `.env`)

All fixtures use unique TAG/phone suffixes; exact UUIDs are generated at
runtime per test and tracked in that test's cleanup arrays:
- `createRider` (`name=E2E Settle Rider <suffix>`, unique `phone`,
  `total_settled=0`, `outstanding_penalty_debt=0`).
- `seedOrder` (`customerName=E2E Settle Order <suffix>`, unique customer phone,
  `order_status='cancelled'`, `cancellation_stage=3`, `rider_earning=null`,
  `payment_method='online'`, `payment_status='requires_refund'`,
  `updated_at=now`).
- `order_returns` (`status='returned'`, `return_leg_earning=40`,
  `confirmed_at=now`, `handed_back_at=now`, `penalty_amount=0`).
- Integration tests add delivered/return/cancelled fixtures with explicit
  `delivered_at`, `rider_earning`, `rider_base_pay`, `rider_return_pay`,
  `rider_peak_pay`, and legacy settlement/return rows per test.
- Cleanup deletes only fixture IDs. Normal-operation guards reject deleting
  requests, allocations and payments, so test support removes settlement ledger
  rows through a direct PostgreSQL connection (`SUPABASE_DB_URL`) inside a
  transaction with `session_replication_role = 'replica'` (triggers disabled),
  then deletes legacy settlements, returns, orders, customers, riders by ID.
  E2E teardown runs orders → customers → rider settlements → riders.

## Expected numeric values (tickets #220–#223)

| Scenario | Expected DB / read result |
| --- | --- |
| Delivered order earned 30 | 1 `rider_earnings` row (delivery, 30), position outstanding 30, cash payable 30 |
| Reserve 30 | 1 pending request, cash 30, earning allocated, reopen returns same id |
| Confirm pending 30 | 1 payment 30, status confirmed, `total_settled` +30, retry returns same payment |
| Cancel pending | status cancelled, 0 payments, earning outstanding again |
| ₹1,500 paid then ₹700 penalty | original payment 1500/date intact; debt_out / debt 700 |
| ₹1,000 earned, ₹200 debt, ₹800 paid, +₹500 earned | 500 outstanding, 800 payment preserved |
| ₹1,000 paid, ₹500 earned, ₹200 penalty | 300 cash payable |
| Week1 ₹2,000 + Week2 ₹1,500 | 3,500 cash payable, one payment covers both weeks |
| Cancelled stage order 40 | 1 cancelled_after_pickup earning 40 with transition instant |
| Returned handback 25 | 1 return_leg earning 25, separate from order outbound |
| Batch two orders delivered 30+35 | 2 delivery facts, per-order attribution |
| Zero-cash confirmed settlement | 0 `rider_payments`, 1 confirmed request; position/paymentHistory/last_payment all show only earlier cash 1,500 |
| Legacy cancelled order (no cancellation instant) | 1 cancelled_after_pickup fact with amount, `earned_at=null`, `needs_review=true`, held not payable |
| Legacy settlement recorded gross below covered facts | covered fact(s) held, no earning allocations, held not payable |
| Legacy allocation/request/payment integrity | allocated earning delete blocked; payment/allocation/request UPDATE and DELETE blocked; pending allocation delete outside cancel blocked; cancel still releases pending allocations |
| Browser settlement fixture | owner sees balance ₹40, outstanding ₹40, paid —, debt ₹0; rider sees Unsettled ₹40 |
| Reserve (pending) | request `pending|40|40`; 0 payments; second owner view sees Pending ₹40; rider sees Pending settlement ₹40 and no Last cash paid |
| Confirm paid | request `confirmed|40|40`; 1 payment 40; `total_settled=40`; no legacy `rider_settlements` row; owner button disabled, balance ₹0, paid ₹40; rider status Settled, cash paid ₹40, final payable ₹0, payment history ₹40 |

## Write risk

- Hosted **test** Supabase DB only; no production writes.
- Migration is additive (`CREATE TABLE/INDEX/FUNCTION/TRIGGER`, one nullable
  column on `order_returns`). No destructive statements.
- Triggers capture facts for orders/returns created after migration.

## Steps / pass-fail

1. `npm run typecheck` and `npm run lint` — pass required.
2. `npx vitest run --config vitest.integration.config.ts src/tests/integration/settlement/...`
   against hosted test DB — all pass required.
3. Local unit suite for touched files — pass required.
4. Fresh migration replay: `node scripts/replay-migrations.js` — pass requires
   `REPLAY-OK: 150/150` (or current migration count).
5. Browser path (`src/tests/e2e/rider-return-settlement.spec.ts`): owner
   `/admin/settlements` reserve → second owner context/reload pending →
   rider `/rider/dashboard` Earnings pending → confirm → owner/rider settled
   parity. Pass requires all assertions above and no console/page errors.
6. Spec gate: `npm run verify:spec`; integration settlement suite; targeted
   E2E spec pass.

## Cleanup

Per-test `afterEach` deletes only rows created by that test's fixture IDs;
`deleteRider`/`deleteOrder` helpers remove ledger rows before parents.

## Results (2026-12-30/31)

- `npm run typecheck` + `npm run lint`: pass.
- Targeted unit (settlement/rider/owner/components, 12 files): 314 passed,
  including unknown components shown as `—`, ledger/legacy merge, pagination
  query chains and cash/penalty/debt history parity.
- Hosted test DB migrations: both `20261230000000_rider_settlement_ledger.sql`
  and `20261230000001_rider_settlement_cutover.sql` applied and recorded in
  `supabase_migrations.schema_migrations`; later edits re-applied and fresh
  `node scripts/replay-migrations.js` reports
  `REPLAY-OK: 150/150 migrations applied with 0 failures`.
- Targeted ledger + cutover integration (final tree, included in the full
  settlement suite below): 29 tests pass (ledger 24, cutover 5).
- Full settlement + downstream integration (final tree): `npx vitest run
  --config vitest.integration.config.ts src/tests/integration/settlement
  src/tests/integration/orders/downstream-rider-payout.test.ts` — 7 files /
  45 tests passed. Cleanup helper verified via final DB query: 0 residual
  fixture riders, orphan earnings/requests/payments or legacy settlements
  for `IT-LEDGER-%`, `IT-CUTOVER-%`, `E2E Trip Rider`, `E2E Settle Rider`,
  `E2E Return Rider`.
- Review fixes verified: payment/allocation/request deletes blocked
  (including pending allocation and zero-allocation confirmed request);
  pending allocation deletion outside cancel rejected while cancel still
  releases; null-preserving `list_rider_settlement_positions` in both
  migrations; paginated owner settlement history reads 402 rows (201 legacy +
  201 confirmed requests, including 201 earning allocations) past the API page
  cap; test fixture cleanup uses a direct DB transaction with triggers
  disabled.
- Browser E2E: `npx playwright test src/tests/e2e/rider-trip-payout.spec.ts`
  — 1 passed (1.6m, ledger reserve/confirm, one payment, no legacy row,
  owner/rider history parity). `npx playwright test
  src/tests/e2e/rider-return-settlement.spec.ts` — 2 passed (44.9s; reserve →
  pending on both owner views → rider pending → confirm → settled parity;
  stage-3 handback assertion made refresh-race safe: polls DB `returned`, then
  accepts done marker or unmounted return card).
- `npm run verify:static`: all static gates passed.
- `npm run verify:spec` (final tree, 2026-12-31): pass — lint, typecheck,
  all static gates, unit **442 files / 4,273 tests**, and `next build`
  (exit 0). Includes the new `riderEarningsRoute` pagination-forwarding unit
  test, the route keeping the one-argument earnings read when no pagination
  params are supplied, and the legacy BUG-051 source assertion updated for
  server-supplied settlement periods (panel no longer computes
  `getCurrentWeekRange`).
- Pre-existing flakes observed only in earlier failed gate attempts (unrelated
  to this spec, no code changed): `security/vc-5.1-delivery-fee-evasion.test.ts`
  failed near UTC 23:59 because its fixture closes at `23:59`, and
  `components/admin/ReportsClient.test.tsx` month-navigation timed out under
  an ad-hoc two-worker run. Both pass standalone and in the final default
  `npm run verify:spec` run.
