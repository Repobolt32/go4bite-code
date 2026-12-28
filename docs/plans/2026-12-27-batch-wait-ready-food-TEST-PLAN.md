# Test plan — rider holds two orders, one ready + one still preparing (batch waiting)

Date: 2026-12-27
Prompt: "when rider get notification of both the orders and one is prepared and other is still in prep … till how much time it should wait … what happens in that?"

## Canonical source
- `src/lib/batch.ts` — delay gate (`isDelayBatchable`, `PROMISE_BUFFER_MIN=10`, `prepRemainingMinutes` 0 when ready).
- `src/app/actions/riderActions.server.ts` — `acceptOrder` (two-active cap, second accept delay gate without first-prep), `verifyRiderPickupCode`.
- `src/app/actions/ownerActions.ts` — `dispatchOrder` (batch sibling must be ready), `combineHeldPair`.
- `supabase/migrations/20261106000000_rider_entered_pickup_otp.sql` — `verify_pickup_code` batch all-ready rule.
- `src/components/rider/TerminalView.tsx` / `PickupCodeDisplay.tsx` — pair card, waiting message, pickup entry enabled only for `ready`.
- `src/components/owner/OrderCard.tsx` — Dispatch button only for `ready`; combined banner.
- `src/lib/riderPush.ts` + `src/app/actions/ownerActions.ts:204,246` — push fan-out on owner accept / food ready (code review only; no live push sent).

## Fixture (exact IDs)
Restaurant resolved via `NEXT_PUBLIC_RESTO_ID` from `.env`. Coordinates: resto lat/lng from `.env`.

| Entity | ID / value |
|---|---|
| Rider R | `a0000000-0000-4000-8000-000000000003` — name/username `E2E WAIT RIDER 20261227`, phone `9100000123`, `is_active=true`, `is_online=true` |
| Order A | `a0000000-0000-4000-8000-000000000001` — customer `E2E WAIT 20261227 A`, phone `9100000124`, status `ready`, `rider_id=R`, `batch_id=null`, `rider_accepted_at=now-5m`, `food_ready_at=now-1m`, `prep_deadline=now+15m`, lat=restoLat+0.0100, lng=restoLng |
| Order B | `a0000000-0000-4000-8000-000000000002` — customer `E2E WAIT 20261227 B`, phone `9100000125`, status `preparing`, `rider_id=R`, `batch_id=null`, `rider_accepted_at=now-4m`, `food_ready_at=null`, `prep_deadline=now+15m`, lat=restoLat+0.0104, lng=restoLng |

Both orders: `distance_km=3`, `duration_seconds=600`, `rider_earning=40`, `total_amount=240`, `delivery_fee=40`, `payment_method='cod'`, `payment_status='pending'`, items `[{id:'e2e-probe',name:'E2E Probe Dish',price:200,quantity:1}]`. A is nearer the restaurant, so A should be stop 1 and B stop 2 after merge.

Expected numeric values:
- Delay gate at merge: B remaining prep ≈ 15 min (`prepRemainingMinutes`), solo travel 10 min (`600 s`), promise = 15 + 10 + 10 = 35 min. Batched route A→B is ~44 m longer than solo route; batched ETA should be ≤ solo + 10 min and ≤ 35 min → merge allowed (unless Google routing fails).
- Once merged: `batch_id` same non-null UUID on A and B; `batch_index` A=1, B=2; `batches` count for R = 1.
- No wait-timeout/cooling timer exists in UI or server paths tested; elapsed wait is unbounded until B is marked ready (or one order is cancelled).

## Steps and pass/fail
Write risk: hosted Supabase test DB only; fixed fixture rows inserted/updated/deleted by the test; no push notifications triggered (owner accept / food-ready actions are not called through the app; B is marked ready by direct DB update; no push_subscriptions rows touched).

### Phase 1 — rider holds two solo orders (unbatched pair), A ready, B preparing
1. Seed fixture. PASS if both order rows and rider insert cleanly.
2. Admin `/admin/orders?q=E2E%20WAIT%2020261227` (minted admin cookie). PASS if both cards render; A shows `Dispatch`; B shows `Food Is Ready`; neither shows `Dispatch`.
3. Rider `/rider/dashboard` (minted rider cookie for R). PASS if `unbatched-pair-card` shows `Double Delivery · 2 stops`; stop A pickup input enabled; stop B pickup input disabled with text `Waiting for restaurant to mark the order ready.`; no countdown/wait timer text; no `Navigate` yet.
4. Admin clicks A's `Dispatch`. PASS if A DB `order_status='out_for_delivery'`, `manual_dispatch=true`, `pickup_otp_verified_at` non-null; B remains `preparing`, `batch_id=null`, `pickup_otp_verified_at=null`. FAIL if dispatch blocked or B changed.
5. Rider reload. PASS if pair card remains; A stop shows enabled `Delivered`; B still shows waiting/disabled input. This proves first ready order can be picked up without waiting for B.

### Phase 2 — merged batch with the same one-ready/one-preparing state
6. Reset A to `ready`, B `preparing`, clear `batch_id`, `batch_index`, `pickup_otp_verified_at`, `manual_dispatch`, `manual_dispatch_note`, `rider_started_at`; delete R's `batches` rows; re-open admin search.
7. Wait for/click `Merge into 1 trip` on card A. PASS if both orders get same non-null `batch_id`; A `batch_index=1`, B `batch_index=2`; one `batches` row for R; `Failed to merge` toast absent.
8. Admin clicks A's `Dispatch`. PASS if error `Dispatch failed: Batch sibling is not ready — trip not dispatched` shown; DB unchanged (A ready, B preparing, no `pickup_otp_verified_at`).
9. Read code shown in card A `pickup-code-panel`. Rider reload: PASS if `Batch Trip · 2 stops`; stop A pickup input enabled; stop B disabled + waiting text; enter A's code and submit. PASS if error `Order is not ready to dispatch`; DB unchanged.
10. Wait ≥15 s (one owner poll interval) without changing anything. PASS if batch intact and both orders statuses unchanged — no automatic dissolve/timeout/split.
11. Direct DB update B to `ready` with `food_ready_at=now` (simulates kitchen; avoids pushing notifications). Reload rider: PASS if both stop pickup inputs enabled. Admin click A's `Dispatch`: PASS if both A and B become `out_for_delivery`, both `pickup_otp_verified_at` non-null, `manual_dispatch=true` (owner dispatch); rider shows `Batch Trip · 2 stops` with both `Delivered` buttons (stop 2 disabled until stop 1 delivered per F11).
12. Static check: no cron/job/UI timer auto-splits or auto-cancels a rider-held waiting batch (auto-cancel sweep filters `rider_id IS NULL`). Pass if confirmed.

## Cleanup
Delete (service role): order rows A and B (cascades `order_items`, `order_pickup_codes`), any `batches` rows for R, any `rider_settlements`/`order_returns` rows for A/B/R if created unexpectedly, then rider R. Verify no fixture rows remain. Leave `docs/plans/2026-12-27-batch-wait-ready-food-TEST-PLAN.md` in place (project protocol; no file deletion).
