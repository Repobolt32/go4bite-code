# Spec #208 — Automatic ready-only batching: hosted test DB test plan

Date: 2026-12-28
Branch: `feat/208-automatic-batching` (integration), ticket branches `feat/208-209` … `feat/208-216`.

## Canonical source

- Spec: GitHub issue `#208` (Repobolt32/go4bite)
- Tickets: `#209`–`#216`
- Target environment: hosted **test** Supabase project configured by `.env`
  (`NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_DB_URL`, `SUPABASE_SECRET_KEY`) — never production.

## Fixtures

All integration tests create their own rows with unique suffixes (`src/tests/integration/support/db.ts`):
- restaurant: resolved via `NEXT_PUBLIC_RESTO_ID` (`resolveRestaurantId`)
- riders: `createRider()` with unique phone/username; deleted by `deleteRider()`
- orders: `createTestOrder()` / per-test helper rows; cleaned up in `afterEach`/`afterAll`
- menu items: `createMenuItem()`; deleted by `deleteMenuItem()`
- offers/settings rows: test-owned, deleted after each test
- known hosted-test hazards (orphan ready order batch membership and legacy same-rider post-pickup pair) are **not** mutated by tests; new tests use their own rows. Fixture cleanup only deletes rows created by the test.

Exact IDs are created at runtime per test; no restaurant-specific literals are hard-coded in tests or migrations.

## Expected numeric values

Payout rules are read from existing pricing helpers/columns:
- stop 1: `base + peak` (no return pay)
- stop 2 (final stop): `base + return + peak` (frozen peak per order)
- solo survivor after separation/cancellation: solo `rider_earning` with frozen peak pay, no return pay on non-final stop
- return pay only on the final stop; legacy `peak_pay` NULL treated as 0
- assertions compare against values computed by the same shared pricing helper and persisted `orders`/`batches` columns (no hard-coded currency amounts).

## Steps / pass-fail

1. **Additive migrations only** applied to hosted test DB via `scripts/apply_migrations.mjs` after each ticket merge (allowlist updated in `scripts/apply_migrations.mjs`).
   - Pass: migration version recorded in `supabase_migrations.schema_migrations`; existing integration tests still green.
   - Fail: any destructive statement runs before #216 confirmation, or migration breaks existing RPCs.
2. **Per-ticket unit/RTL**: `npm run typecheck` + `npm run test:changed` (or targeted vitest files).
   - Pass: all tests pass, no skips added.
3. **Per-ticket hosted-DB integration**: `npx vitest run --config vitest.integration.config.ts <target-files>`.
   - Pass: assertions on persisted rows (batch membership, stop order, pickup codes, `pickup_issue_at`, payouts, rejections, delivery credit) and refusal results match tickets.
4. **Spec gate**: `npm run verify:spec` + targeted integration suites + `npm run test:e2e:smoke` where runtime UI changed (batch/dispatch/rider terminal flows).
5. **#216 contract migration**: dependency re-check documented; destructive drop migration file created and documented, **not applied** to hosted DB/production without explicit user confirmation. Deployment order and evidence: [`2026-12-28-spec-208-batch-rpc-contract-RUNBOOK.md`](2026-12-28-spec-208-batch-rpc-contract-RUNBOOK.md).

## Write risk

- Hosted test Supabase DB: additive DDL (`ALTER TABLE ... ADD COLUMN`, `CREATE OR REPLACE FUNCTION`, new indexes/RPCs) plus test-owned row inserts/deletes. Existing test rows are not bulk-repaired or deleted. Destructive DROP is deferred to explicit confirmation.
- No production writes, no Razorpay/webhook/auth changes.

## Cleanup

- Each integration test removes its own riders/orders/menu items/offers/settings in `afterEach`/`afterAll` (relying on existing support helpers).
- Migration ledger rows remain (intended); added column/functions remain during expand window until contract confirmation.
