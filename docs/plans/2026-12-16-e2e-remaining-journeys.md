# E2E rebuild — remaining critical journeys

Date: 2026-12-16
Branch: `fix/e2e-determinism-migration-ledger`
Sources: `docs/plans/2026-12-16-e2e-rebuild-handoff.md`, `review-e2e-tests.md`
Guidance: `.agents/skills/playwright-best-practices` (user-facing locators, web-first assertions, no `waitForTimeout`, independent fixtures, stub only the external provider widget)

## Context

The rebuilt E2E layer had 3 specs / 5 `@smoke` tests on this branch (owner/rider
login, online cancel/refund stages 0 + 2, full COD journey). `review-e2e-tests.md`
listed three critical journeys without browser coverage:

1. **Razorpay online order** (online checkout creation, server-side rejection of
   client-trusted payment callbacks, paid online order flowing to owner/rider
   delivery).
2. **Owner release window + manual dispatch** (confirmed order hidden until the
   customer's free-cancel window ends; unassigned ready order dispatched and
   closed out by the owner).
3. **Rider return / settlement** (stage-3 cancel creates a return + owner handback
   code; rider handback OTP; weekly settlement pays the return leg).

This plan adds those specs using the existing helpers (`support/db.ts`,
`support/auth.ts`, `support/env.ts`, `support/fixtures.ts`) and one tiny
testability-only change in `ReturnOtpPanel`. No business logic changes. The
separate integration-suite rebuild runs against the hosted Supabase project
configured in `.env`.

## Decisions

- **Razorpay online path:** route-stub only the external widget script
  (`https://checkout.razorpay.com/v1/checkout.js`) with a fake `window.Razorpay`.
  Clicking "Pay & Order" still runs the real server actions, including one
  test-mode `generateRazorpayOrder` provider call. Guard with
  `NEXT_PUBLIC_RAZORPAY_KEY_ID` / `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`
  required and key prefixed `rzp_test_`; fail fast, never skip. Real capture /
  webhook HMAC / replay cases stay in the future integration suite.
- **Smoke tag:** tag the new tests `@smoke`; CI protects PRs through `@smoke`.
  Suite grows from 3 specs / 5 tests to 6 specs / 11 tests.
- **Serial, workers=1:** one shared hosted DB; every test creates unique,
  prefix-tagged rows and cleans them up through the `resources` fixture.

## Changes

### 1. Shared E2E support

- `src/tests/e2e/support/db.ts`
  - Extend `OrderRow` + `ORDER_COLUMNS` with `created_at`, `paid_at`,
    `razorpay_order_id`, `razorpay_payment_id`, `manual_dispatch`,
    `manual_dispatch_note`, `accepted_at`, `food_ready_at`, `rider_started_at`.
  - Add `deleteRiderSettlements(riderId)` because
    `rider_settlements.rider_id` is `ON DELETE RESTRICT`.
  - Add `seedOrder(input)` (explicit order state; optional real delivery code via
    `withDeliveryCode`, which mints hash + sealed copy after insert).
  - Add `readPayoutConfig()` + independent `expectedRiderPayout(distance, config)`
    oracle for payout assertions.
  - Add `deleteOrdersByPhones(phones)` safety net for orders created by UI before
    their id is registered.
- `src/tests/e2e/support/fixtures.ts`
  - Teardown: delete tracked orders, safety-net delete by customer phones,
    delete customers, then for riders with no remaining orders delete their
    `rider_settlements` rows before deleting the rider.
  - Add `newAdminContext(browser, baseURL?)` and
    `newRiderContext(browser, rider, { baseURL?, geolocation? })`.
- `src/tests/e2e/support/env.ts`
  - Add lazy getters `razorpayPublicKeyId`, `razorpayKeyId`, `razorpayKeySecret`
    (missing/non-test public or server key throws).
- `src/components/owner/ReturnOtpPanel.tsx`
  - Add `data-testid="return-otp-code"` on the OTP value (no behavior change).

### 2. `src/tests/e2e/owner-release-dispatch.spec.ts`

`test.describe('Owner release window and manual dispatch @smoke')`

1. **Release window:** seed COD `confirmed` order `created_at = now`; owner page
   warm; assert customer name absent (no card, no `new-order-popup`). Backdate
   only this row to `now - 60s`; reload; assert card and popup visible (75 s
   popup timeout); click card `Accept Order`; poll `preparing` + `accepted_at`
   non-null.
2. **Manual dispatch on unassigned ready order:** seed COD `ready` order with
   `rider_id/rider_earning null` and delivery-point lat/lng; owner clicks
   `Manual dispatch`; expect toast `Manual dispatch recorded - no rider assigned`
   and card moves with `Manual dispatch` badge. Assert DB `out_for_delivery`,
   `pickup_otp_verified_at` set, `manual_dispatch = true`,
   `manual_dispatch_note = 'Owner dispatch: visual pickup code confirmed'`,
   rider fields null; `order_pickup_codes` closed (`closed_reason='dispatched'`,
   `closed_by='owner'`). Click `Delivered`; poll `delivered` + `delivered_at` +
   COD `payment_status='paid'`; customer tracker shows delivered step current.

### 3. `src/tests/e2e/online-payment.spec.ts`

Local helper `stubRazorpayCheckout(page)` fulfills the widget URL with a fake
`window.Razorpay` recording `options` + `open()` on `window.__razorpayE2E`.
`assertRazorpayTestMode()` requires test keys and refuses a non-test DB-saved key.

`test.describe('Online Razorpay order path @smoke')`

1. **Online checkout + forged callback:** menu add → checkout → fill → Detect
   Location → wait verified + Pay button enabled → click Pay (consent modal
   handled if it appears) → wait stub open. Find order by unique phone; assert DB
   `online`/`pending`/`created`, `razorpay_order_id` set, `paid_at` null. Assert
   stub options `order_id` matches, `amount = round(total * 100)`, key
   `rzp_test_`, handler present. Invoke `options.handler` with forged signature;
   expect error `Signature verification failed.` and DB unchanged (still
   pending/created, no payment id); URL stays `/checkout`. One orphaned test-mode
   provider order (no charge) noted in spec comment.
2. **Captured online order journey:** seed rider + online paid confirmed order
   (`paid_at = now-60s`, rider assigned, delivery code minted via
   `withDeliveryCode`, seeded `razorpay_payment_id`, distance 3, delivery point).
   Owner accepts → Food Ready → Manual dispatch (toast with assigned rider;
   DB `out_for_delivery`, `pickup_otp_verified_at`, `manual_dispatch`,
   `rider_started_at`, pickup code closed). Customer tracker reveals 4-digit
   handover code; rider opens dashboard (geolocation at delivery point), clicks
   `Delivered`, fills `#delivery-code-<id>`, `Yes, Delivered`. Assert DB
   `delivered`, timestamps non-null, `payment_status='paid'`, seeded payment id
   unchanged, `rider_earning == expectedRiderPayout(3, config)`; rider totals
   `total_deliveries=1`, `total_earnings ≈ rider_earning`; tracker delivered
   step current.

### 4. `src/tests/e2e/rider-return-settlement.spec.ts`

`test.describe('Rider return handback and weekly settlement @smoke')`

1. **Stage-3 cancel → return → owner code → rider OTP:** seed rider +
   `out_for_delivery` online paid order (rider assigned, lat/lng, distance 3,
   total 240, fee 40, `paid_at=now`, pickup verified, no captured payment id).
   Cancel via tracker; assert `cancelled_by='customer'`, stage 3,
   `cancellation_refund_amount = 240 - 40 - fee`, `payment_status='requires_refund'`.
   Assert `order_returns` pending/rider/null handback/`return_leg_earning ==
   expectedRiderPayout(3, config)`; `order_return_otps` attempts 0, expiry future.
   Owner `/admin/orders` Food Returns card shows `Return Code` with matching
   digits via `[data-testid="return-otp-code"]`. Rider `/rider/dashboard` shows
   `Return to restaurant`; wrong code increments attempts to 1 and errors; real
   code shows done message and sets returned/confirmed_by rider/timestamps. Owner
   search-scoped reload no longer renders the card or Food Returns.
2. **Weekly settlement pays returned leg once:** seed rider + cancelled order
   (`updated_at=now`, stage 3, rider assigned, `rider_earning null`) + returned
   `order_returns` row (`return_leg_earning 40`, confirmed now). Owner
   `/admin/settlements`: row shows balance `₹40`, paid `—`, debt `₹0`. Accept
   `window.confirm` on Settle; poll `rider_settlements` row
   `0|40|40|settled`; assert rider `total_settled=40`,
   `outstanding_penalty_debt=0`; UI shows `Settled`, paid `₹40`, balance `₹0`.

### 5. Docs / repo state

- Saved this plan.
- Updated `review-e2e-tests.md`, `docs/plans/2026-12-16-testing-suite-inventory.md`,
  `CLAUDE.md` command table + E2E summary, and closed remaining coverage in
  `docs/plans/2026-12-16-e2e-rebuild-handoff.md`.
- No `package.json` / workflow changes; existing scripts pick up new files.
- Not committed.

## Verification (completed 2026-12-16)

1. `npm run lint && npm run typecheck`: pass (no warnings/errors).
2. Targeted unit: `npx vitest run src/tests/unit/components/owner/PendingReturns.test.tsx
   src/tests/unit/components/rider/ReturnToRestaurantCard.test.tsx`: 7 passed.
3. New specs on dev (serial): 6 passed (~1.9–3 min).
4. Full E2E on dev (`npx playwright test --workers=1`): 11 passed (3.0m).
5. Prod-build smoke (`E2E_WEB_SERVER=prod E2E_REUSE_SERVER=false npx playwright
   test --grep @smoke`): build + start + 11 passed (2.3m).
6. `npm run verify:static`: all gates passed.

## Risks / constraints

- Shared hosted DB: unique-prefixed rows, fixture cleanup even on failure; never
  mutate global settings (`restaurant_settings`, `app_settings` read-only).
  Settlement FK is `ON DELETE RESTRICT` — teardown deletes orders first, then
  rider settlements, then the throwaway rider.
- Provider call scope: online test 1 makes one Razorpay test-mode order-creation
  call guarded by `rzp_test_`; leaves one orphaned test-mode provider order (no
  money moves).
- Poll intervals: admin bell/owner dashboard 15 s, rider OTP panel 5 s, owner
  return polling; assertions use generous timeouts, no fixed sleeps.
- Out of scope: integration suite rebuild, webhook HMAC/replay/RLS/forged-capture
  verification beyond the client callback rejection, unit-test audit ticket
  #131, and any commit/push.
