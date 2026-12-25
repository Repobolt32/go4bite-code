# Split delivery charge / rider payout — TEST PLAN (Ticket #186)

## Canonical source

- Migration: `supabase/migrations/20261224000000_split_delivery_charge_rider_payout.sql`
- Integration test: `src/tests/integration/db/split-delivery-charge-rider-payout.test.ts`
- Runner: `scripts/apply_migrations.mjs` (new migration appended chronologically)
- Target DB: hosted Supabase project from local `.env` (`SUPABASE_DB_URL`), never Docker/local DB

## Pre-migration snapshot (captured 2026-12-24 before applying migration)

`app_settings` rows:

| id | delivery_flat_upto_2_km | delivery_per_km_above_2 | return/peak |
| --- | --- | --- | --- |
| `global` | 20.00 | 12.00 | disabled / defaults |
| `1` | 20.00 | 12.00 | disabled / defaults |

Existing history fixture rows (exact IDs):

| Table | ID | Pre-migration values |
| --- | --- | --- |
| `orders` | `14275f88-ab97-4383-9f75-c565a9847743` | `delivery_fee=20`, `rider_earning=20`, `rider_base_pay=20`, `rider_return_pay=0`, `rider_peak_pay=0` |
| `orders` | `9e73461a-2609-44bc-9014-771f9052f19e` | `delivery_fee=48`, `rider_earning=48`, `rider_base_pay=null`, `rider_return_pay=null`, `rider_peak_pay=null` |
| `rider_settlements` | `91f81f8e-3723-47c0-a849-cdeacaf50ad2` | `total_earnings=492`, `delivered_base_pay=0`, `delivered_return_pay=0`, `delivered_peak_pay=0` |

Migration ledger before apply: latest recorded version `20261222000003` (`settlement_breakdown_snapshots`).
Columns `rider_base_flat_upto_2_km` and `rider_base_per_km_above_2` verified absent pre-apply
(`column "rider_base_flat_upto_2_km" does not exist`).

## Expected numeric values after migration

- Backfilled `rider_base_flat_upto_2_km = 20`, `rider_base_per_km_above_2 = 12` for both
  `app_settings` rows (`global`, `1`), matching the prior unified values.
- `getDeliveryFeeConfig()` -> `{ flatUpTo2Km: 20, perKmAbove2: 12 }`;
  `getRiderPayoutConfig()` base -> `20 / 12`.
- Rider base payout at 3.3 km with return/peak off -> `round(3.3 * 12) = 40`.
- Changing customer columns to `30 / 20` -> customer fee at 3.3 km = `round(3.3 * 20) = 66`;
  rider payout config unchanged `20 / 12` (trip base still 40).
- Changing rider base to `25 / 15` -> rider base at 3.3 km = `round(3.3 * 15) = round(49.5) = 50`;
  customer config unchanged `30 / 20` (fee 66).
- Constraint rejection cases: `(20, 9)`, `(0, 12)`, `(10001, 12)`, `(20, 0)`, `(20, 1001)`;
  valid boundary `(20, 10)` accepted (`2 * 10 >= 20`).
- Existing order/settlement fixture rows remain exactly equal to the pre-migration table above.

## Steps and pass/fail

1. Static/unit/typecheck before DB write: `npm run typecheck`, targeted unit tests,
   `npm run verify:static` — PASS if exit code 0.
2. Apply only the new migration with `node scripts/apply_migrations.mjs` — PASS if runner prints
   `Successfully executed and recorded ...20261224000000_split_delivery_charge_rider_payout.sql`
   and ledger gains version `20261224000000`; existing migrations skipped.
3. Verify DB shape/backfill: query `app_settings` for new columns/defaults across rows — PASS if
   columns exist and both rows hold `20 / 12` equal to pre-migration unified values.
4. Run integration test:
   `npx vitest run --config vitest.integration.config.ts src/tests/integration/db/split-delivery-charge-rider-payout.test.ts`
   — PASS if all tests pass: columns + backfill, constraint rejects/accepts, reader independence,
   existing orders/settlements untouched.
5. Verify cleanup: query `app_settings` again — PASS if rows equal pre-test snapshot and no new
   rows/tables/orders/settlements created by the test.

## Write risk

- Migration: additive columns with NOT NULL defaults and additive check constraint; updates
  `app_settings` rider base columns only (backfill from `delivery_flat_upto_2_km` /
  `delivery_per_km_above_2`). No drops, no deletes, no order/settlement writes.
- Integration test: updates `app_settings` rows temporarily (customer/rider pair values and
  constraint probes), restoring the full pre-test row snapshot in `afterEach` and `afterAll`.
  Creates no orders, settlements, riders, or other rows.
- Migration ledger row is intentionally retained (permanent applied migration).

## Cleanup

- Integration test restores all `app_settings` rows from its full-row snapshot.
- No fixture rows are created; existing order/settlement rows are read-only.
- Migration is additive and permanent (no rollback required); `.env` remains gitignored.
