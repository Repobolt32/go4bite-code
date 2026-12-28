# Current behavior report — rider holds two orders, one ready and one still preparing

**Date:** 2026-12-27
**Branch / commit:** `main` @ `a8cc0213`
**Scope:** Live behavior of the owner/rider batch-wait path when one rider holds two orders and one is `ready` while the other is still `preparing`. Covers both the unmerged rider-held pair and the post-hoc merged batch.
**Method:** Live Playwright/browser run against the local dev server (port 3000) and the hosted Supabase test DB, with fixed fixture rows; targeted unit tests; direct inspection of source, SQL migrations and tests. **No product code was changed.** No `Food Is Ready` / owner `Accept Order` action was fired during the live run, so no real push notifications were sent. Full fixture setup, steps and cleanup are in `docs/plans/2026-12-27-batch-wait-ready-food-TEST-PLAN.md`.

---

## 1. Executive summary

There is **no waiting-time limit, countdown, or timeout** in either the unmerged pair or the merged batch.

- **Before the owner merges the two orders:** the rider is not forced to wait for the preparing order. The ready order can be dispatched by the owner by itself while the second order stays in `preparing`. The rider sees the ready order's pickup input enabled and the preparing order's input disabled with a waiting message. Dispatching the ready order moves only that order to `out_for_delivery`.
- **After the owner clicks `Merge into 1 trip`:** the ready order becomes locked to the preparing order. Owner `Dispatch` on the ready order fails with `Batch sibling is not ready — trip not dispatched`; the rider entering the ready order's pickup code fails with `Order is not ready to dispatch`. Both orders stay unchanged until the second order is marked `ready`. There is no unmerge button and no timer. Once the second order is marked `ready`, a single dispatch sends both orders to `out_for_delivery` together.
- The **10-minute value (`PROMISE_BUFFER_MIN = 10`)** is only a batching eligibility rule checked when accepting/merging, not a wait timer. It decides whether a second order may be batched at all during the checkout/accept/merge calculation; once merged, nothing re-checks elapsed waiting time.
- **Automatic notifications:** code sends a push notification to *all* saved rider push subscriptions whenever an order becomes `preparing` or `ready`, with no online/busy/eligibility filter. The in-app full-screen offer popup is separately gated by server rules and shows one offer at a time; a rider with one active order can still be offered and accept a second order if the 10-minute gate passes. Neither push delivery nor acceptance of two live offers was tested live — those findings are code/unit-test only.

---

## 2. What actually happens, step by step

### 2.1 Rider receives/accepted both orders (solo pair, before owner merge)

- Rider acceptance (`src/app/actions/riderActions.server.ts:269-528`) allows at most **2 active orders** (`:379`).
- If the rider already has one active order:
  - it refuses a second order if the first is already `out_for_delivery` (`:394`);
  - otherwise it checks the route/promise gate and refuses with `Order too far to batch with your current order` if it fails (`:417-480`).
- Accepting sets `rider_id` and `rider_accepted_at` (`:493`) and **never creates a batch row**. Batching is owner-decided later.
- The two rider orders therefore sit as **solo orders with `batch_id = null`**.
- Server offer logic (`getOffersForRider`, `:1046-1230`) returns no offers if the rider is offline, locked, has 2 active orders, or has one active order that is `out_for_delivery` (`:1082-1111`). With one active preparing/ready order, remaining offers are filtered through the delay gate (`:1171-1225`).
- The in-app offer modal (`src/components/rider/OrderBroadcast.tsx`) shows **one order at a time** (`result.data[0]`, `:67`, `:105`), polls every 30 s (`:115`), and stays enabled after the first acceptance because `hasActiveOrder` is only true at 2 active orders (`src/components/rider/TerminalView.tsx:482`).
- Rider active orders are fetched sorted by `rider_accepted_at` and capped at 2 (`src/lib/riderDashboardRead.ts:264-271`).

### 2.2 Rider screen for an unmerged solo pair

When the rider has two active orders with `batch_id = null`, `TerminalView` renders a display-only grouped card (`src/components/rider/TerminalView.tsx:118-127`, `:376-427`):

- Header: `Double Delivery · 2 stops`
- Subtext: `You accepted both orders · 1 trip total ₹…`
- Stops are ordered by `rider_accepted_at` (`:123-126`).
- For each stop, `PickupCodeEntry` is rendered when its status is `preparing` or `ready` (`:211-219`).
- `PickupCodeDisplay` enables the input and `Confirm pickup` button only when `orderStatus === 'ready'` (`src/components/rider/PickupCodeDisplay.tsx:37`, `:80`, `:102`). For a `preparing` order the input is disabled and the text is exactly:

  `Waiting for the restaurant to mark the order ready.` (`PickupCodeDisplay.tsx:86-90`)

- There is no countdown, timer, auto-split, or auto-cancel UI on the pair card.

### 2.3 Owner trying to dispatch the ready solo order while the second is preparing

- The owner card for a `ready` order shows `Dispatch`; a `preparing` order shows `Food Is Ready` instead (`src/components/owner/OrderCard.tsx:559`, `:576-588`).
- Because the two orders are not batched (`batch_id = null`), owner `Dispatch` on the ready order does **not** look for a sibling (`src/app/actions/ownerActions.ts:271-311` only checks siblings when `batch_id && rider_id`). It dispatches only the clicked order through `dispatch_pickup_order` (`:329-342`).
- Result: the ready order becomes `out_for_delivery` with `manual_dispatch = true` and a non-null `pickup_otp_verified_at`; the preparing order remains `preparing`, `batch_id = null`, `pickup_otp_verified_at = null`.
- On the rider page after reload, the pair card remains: the dispatched stop now has a `Delivered` button and the page shows a `Navigate` control; the preparing stop still has its disabled pickup input and waiting message. **Not tested:** whether clicking `Delivered` on the dispatched stop completes it normally while the other is still preparing (only the enabled button was observed).

### 2.4 Owner merging a held pair (`Merge into 1 trip`)

- When the owner dashboard detects two solo orders held by the same rider, it passes a `mergeAlert` to `OrderCard`; the card renders `Merge into 1 trip` and `Not now` (`src/components/owner/OrderCard.tsx:179-183`, `:462-485`). `combineHeldPair` is the server action (`src/app/actions/ownerActions.ts:880-1064`).
- It accepts a pair where either order is `preparing` or `ready` (`ownerActions.ts:939-944`), applies the delay gate (`:1010-1021`) and calls the `join_batch_held_pair` RPC (`:1043-1062`).
- On success both orders get the same non-null `batch_id`; the stop order is nearest-to-restaurant first (`src/lib/batch.ts:151-165`), so `batch_index` is 1 for the first stop and 2 for the second; one `batches` row exists for the rider.
- The delay gate used at merge includes the first stop's remaining prep as wait time before travel (`ownerActions.ts:1012-1021`):
  - `batchedEtaMinEffective = batchedEtaMin + prepRemainingMinutes(stop1)`
  - `promiseMin = prepRemainingMinutes(stop2) + soloEtaMin(stop2) + 10`
  - merge is refused with `Merge blocked: stop-2 would miss its promise` if either `batchedEtaMinEffective > soloEtaMin + 10` or `batchedEtaMinEffective > promiseMin`.
- `prepRemainingMinutes` returns `0` for a `ready` order and otherwise `max(0, prep_deadline - now)` (`src/lib/batch.ts:111-121`).
- Observed on the owner's ready-stop card after reload: `Combined · Stop 2 of 2 — tap Dispatch`. Note the banner is hard-coded to “Stop 2 of 2” and is shown on **any** ready order that has a `batch_id` and `rider_id` (`OrderCard.tsx:175-178`, `:488-495`), including the order that was `batch_index = 1` in this test. The rider name is only present in local state immediately after the merge and is absent after reload.

### 2.5 Merged batch while the second order is still preparing

This is the core “wait” state:

- **Owner `Dispatch` on the ready stop is refused.** `dispatchOrder` loads the sibling (`src/app/actions/ownerActions.ts:287-296`); if the sibling is neither `cancelled` nor `ready` it returns `Batch sibling is not ready — trip not dispatched` (`:298-306`). The card UI shows the prefixed error `Dispatch failed: Batch sibling is not ready — trip not dispatched`. The same refusal path is covered by the existing unit test asserting the sibling is not dissolved (`src/tests/unit/actions/ownerActions.test.ts`, `'does not dissolve when the sibling is merely not ready'`).
- **Rider pickup-code entry fails.** The rider UI renders a `Batch Trip · 2 stops` card (`TerminalView.tsx:325-375`). The ready stop's pickup input is enabled; the preparing stop's input is disabled and shows the same waiting message.
  - On submit, `verifyRiderPickupCode` checks the order itself is `ready` and the submitted code matches, then calls SQL `verify_pickup_code` (`src/app/actions/riderActions.server.ts:561-684`).
  - SQL `verify_pickup_code` collects batch members whose status is `ready` or `out_for_delivery` into `v_stop_ids`, counts **all** members of that batch for the rider (`v_batch_count`), and if the counts differ returns `dispatched = false` (`supabase/migrations/20261106000000_rider_entered_pickup_otp.sql:81-101`).
  - The action converts that to `Order is not ready to dispatch` (`riderActions.server.ts:665-668`). No order status is changed and the batch remains intact.
- **Waiting is unbounded.** No timer, countdown, timeout, cron job, or UI control splits or cancels a rider-held waiting batch. The stale-order auto-cancel sweep only touches `order_status IN ('preparing', 'ready') AND rider_id IS NULL` (`supabase/migrations/20261122000000_raise_auto_reject_default.sql:80-86`). A rider-held order/batch is not touched by that sweep. No unmerge button exists; the only batch dissolution paths found are cancellation-side calls to `dissolveBatchForOrder` (`src/lib/batchDissolution.ts:92-139`, called from cancel/delete actions) and dispatch self-healing when a sibling is already `cancelled` (`ownerActions.ts:298-304`) — these were not exercised live.

### 2.6 Once the second order is marked ready

- In the live run, the second order was changed to `ready` by direct DB update (to avoid triggering push notifications). After reload, **both** stops' pickup inputs were enabled.
- Owner `Dispatch` on the first stop now succeeds: `dispatchOrder` builds `stopIds = [clickedReadyOrder, sibling]` (`ownerActions.ts:307-310`) and calls `dispatch_pickup_order` (`:329-332`). Both orders become `out_for_delivery`, both get `pickup_otp_verified_at`, both have `manual_dispatch = true`, and both pickup codes are closed by the SQL dispatch (`supabase/migrations/20261101000002_order_pickup_codes.sql`).
- Rider after dispatch: `Batch Trip · 2 stops`; stop 1's `Delivered` button is enabled; stop 2's `Delivered` button is disabled while stop 1 is not delivered (`TerminalView.tsx:161-163`, `:225-226`). The `Navigate` link targets the final stop with earlier stops as waypoints (`:106-113`).
- **Not tested live:** completing delivery of stop 1 and then stop 2; the rider-verified pickup-code path when both stops are ready (only the owner-Dispatch path was exercised for the successful dispatch).

### 2.7 Notifications and “automatic” two-order offers

These points are from source/unit tests, **not live push testing**:

- `scheduleRiderOrderPush(orderId)` is called from:
  - owner `acceptOrder` (`confirmed → preparing`) — `src/app/actions/ownerActions.ts:204`;
  - owner `markFoodReady` (`preparing → ready`) — `src/app/actions/ownerActions.ts:246`;
  - admin `updateOrderStatus` when the status is `preparing` or `ready` — `src/app/actions/adminActions.ts:315-317`.
- The push scheduler (`src/lib/riderPush.ts:76-153`) loads the order, builds `{ title: 'New order available', body: '… earning' }`, then selects **all rows** from `push_subscriptions` (`:128`) and sends to each (`:143`). There is no filter for rider online status, active order count, penalty lock, or delivery eligibility. FCM native messages use the order-specific tag `order-${content.orderId}` and route `/rider/dashboard` (`:201-206`). So all saved rider devices are fanned out for each order transition; whether a specific phone displays/foregrounds a notification was not tested live.
- The in-app offer popup is a separate system: it is hidden while offline or at 2 active orders (`OrderBroadcast.tsx:186`), polls `getOffersForRider` every 30 s, and refreshes on visibility/foreground push (`:81-129`). The server excludes second offers that fail the delay gate and shows one offer at a time (`:67`, `:105`). After accepting the first of two available orders, the rider has 1 active order so the offer gate stays open; the next offer appears through poll/foreground refresh or later activity — not immediately in the same render.
- The owner does not pick the rider or approve a specific two-order pair when the rider accepts; the owner's decision point comes afterward, when the dashboard offers `Merge into 1 trip` / `Not now`.

---

## 3. Live test evidence

### Environment and fixture

- Dev server: `npm run dev`, `http://localhost:3000` (still running in the session).
- DB: hosted Supabase configured by `.env` (no Docker).
- Owner search URL: `/admin/orders?q=E2E%20WAIT%2020261227` (used so the fixture is inside the 50-newest-row window).
- Rider: `E2E WAIT RIDER 20261227`, id `a0000000-0000-4000-8000-000000000003`, phone `9100000123`, `is_active=true`, `is_online=true`.
- Order A: id `a0000000-0000-4000-8000-000000000001`, customer `E2E WAIT 20261227 A`, status `ready`, rider R, `batch_id=null`, lat `restoLat + 0.0100`, lng `restoLng` (nearer restaurant).
- Order B: id `a0000000-0000-4000-8000-000000000002`, customer `E2E WAIT 20261227 B`, status `preparing`, rider R, `batch_id=null`, lat `restoLat + 0.0104`, lng `restoLng`.
- Both orders: distance 3 km, duration 600 s, rider earning ₹40, total ₹240, `payment_method='cod'`, one item. Exact seed fields are in `docs/plans/2026-12-27-batch-wait-ready-food-TEST-PLAN.md`.
- Push notifications: **none sent** during the live run; the fixture orders were seeded directly and the B→ready transition was a direct DB update, not the owner UI action.

### Phase 1 — unmerged pair (A ready, B preparing)

| Step | Observed result | Pass |
|---|---|---|
| Open owner orders for fixture | Both cards render; A shows `Dispatch` (1), B shows `Food Is Ready` (1) and no `Dispatch` (0) | yes |
| Open rider dashboard | `unbatched-pair-card` shows `Double Delivery · 2 stops`, `You accepted both orders · 1 trip total ₹80`; stop A pickup input enabled; stop B input disabled with `Waiting for the restaurant to mark the order ready.`; no timer/countdown text; no `Navigate` button before dispatch | yes |
| Owner clicks A `Dispatch` | DB: A `out_for_delivery`, `manual_dispatch=true`, `pickup_otp_verified_at` non-null; B remains `preparing`, `batch_id=null`, `pickup_otp_verified_at=null` | yes |
| Rider reload | Pair card remains; A stop has enabled `Delivered`; B still disabled input + waiting text; `Navigate` control appears | yes |
| Cleanup | Fixture rows deleted; verify count 0 | yes — `CLEANUP {"orders":0,"rider":0,"batches":0}` |

Note: the test-plan shorthand at line 37 omits “the” before “restaurant”; the exact source and observed text is **`Waiting for the restaurant to mark the order ready.`**

### Phase 2 — merged batch (A ready/index 1, B preparing/index 2)

| Step | Observed result | Pass |
|---|---|---|
| Reset A ready/B preparing, no batch; owner clicks `Merge into 1 trip` | Both get the same non-null `batch_id`; A `batch_index=1`, B `batch_index=2`; exactly one `batches` row for the rider | yes |
| Owner card after reload | A card text: `Combined · Stop 2 of 2 — tap Dispatch`; A `Dispatch` enabled; B `Food Is Ready` (no `Dispatch`) | yes |
| Owner clicks A `Dispatch` | UI error: `Dispatch failed: Batch sibling is not ready — trip not dispatched`; DB unchanged: A still `ready`, B still `preparing`, no `pickup_otp_verified_at`; batch intact | yes |
| Owner pickup code panel + rider page | Panel shows A's code; rider page shows `Batch Trip · 2 stops`; stop A pickup input enabled; stop B disabled + waiting text; stop A code entry produces alert `Order is not ready to dispatch`; DB unchanged | yes (confirmed in focused rerun with click + sequential key input; the earlier scripted fill did not trigger the React input) |
| Wait 16 s (one owner poll interval) | Batch intact, A still `ready`, B still `preparing`; no split/dissolve/cancel | yes |
| Direct DB update B → `ready` (`food_ready_at=now`) and reload rider | Both stop pickup inputs enabled | yes |
| Owner clicks A `Dispatch` | Both A and B become `out_for_delivery`; both `pickup_otp_verified_at` non-null; both `manual_dispatch=true` | yes |
| Rider after dispatch | `Batch Trip · 2 stops`; stop 1 `Delivered` enabled; stop 2 `Delivered` disabled | yes |
| Cleanup | Fixture rows deleted; verify count 0 | yes — `CLEANUP {"orders":0,"rider":0,"batches":0}` |

### Unit tests / source checks run

- `npm run typecheck` was not needed for this testing session (no product code changed); the existing targeted unit run covered the relevant guards:
  `npx vitest run src/tests/unit/actions/ownerActions.test.ts src/tests/unit/actions/verifyRiderPickupCode.test.ts src/components/rider/TerminalView.test.tsx --testNamePattern="Batch sibling is not ready|does not dissolve when the sibling is merely not ready|waiting message|unbatched pair|not ready for pickup|renders one grouped|blocks the combine when the first stop"`
  → 3 files (2 passed, 1 skipped), **4 tests passed, 201 skipped**.
- Existing unit coverage includes the sibling-not-ready refusal (`ownerActions.test.ts`), merge block when stop-1 prep would make stop-2 miss its promise (`ownerActions.test.ts` around the F8 test), and rider waiting/unbatched-pair and pickup verification behavior (`TerminalView.test.tsx`, `verifyRiderPickupCode.test.ts`).
- No test or build failure was treated as a product failure: the two script assertion mismatches encountered during the first Phase 2 run were test-script issues (expected combined-banner wording with the rider name after reload, and typing into the React input); a focused debug rerun verified the real behavior.

### Cleanup state

- Both fixture orders, the fixture rider, any fixture batch rows, and any dependent rows created by the test were removed; final cleanup output for each completed live run was zero rows (`orders: 0`, `rider: 0`, `batches: 0`).
- Working tree: no product/source changes. Untracked: `.agents/`, `testng.md`, `docs/plans/2026-12-27-batch-wait-ready-food-TEST-PLAN.md` (and this report).

---

## 4. Verified vs not verified

| Claim | Status | Basis |
|---|---|---|
| No timer/countdown waits in unbatched pair; detecting no timer text and B input disabled until ready | **Live-verified** | Phase 1 run + `PickupCodeDisplay.tsx` |
| Solo ready order can be owner-dispatched while sibling is preparing and remains solo | **Live-verified** | Phase 1 run |
| After dispatching solo A, rider sees A `Delivered` enabled, B waiting input | **Live-verified** (button state only; not clicked) | Phase 1 run |
| Owner merge succeeds with A ready, B preparing if gate passes; sets shared batch and indexes | **Live-verified** | Phase 2 run |
| Merged batch blocks owner Dispatch and rider pickup-code entry while sibling preparing, with exact messages | **Live-verified** | Phase 2 run + focused rerun |
| Merged batch does not split/cancel after 16 s with no changes | **Live-verified (16 s only)** | Phase 2 run |
| Once B is ready, owner dispatch sends both orders `out_for_delivery` with OTP/manual-dispatch fields | **Live-verified** | Phase 2 run |
| Rider stop 2 `Delivered` is disabled until stop 1 delivered | **Live-verified (button state only)** | Phase 2 run + `TerminalView.tsx:161-163,225-226` |
| No auto-cancel for rider-held waiting orders; auto-cancel only touches `rider_id IS NULL` | **Code/SQL verified; not waited long enough to hit a cron tick** | `auto_reject_expired_orders` migration |
| No unmerge button or auto-split job | **Code verified; cancel-dissolve path untested live** | `OrderCard.tsx`, `batchDissolution.ts`, actions |
| Push fan-out on preparing/ready transitions to all saved subscriptions, with order-specific tag | **Code verified only** | `riderPush.ts:76-153,201-206`; call sites in `ownerActions.ts:204,246`, `adminActions.ts:315-317` |
| Rider offer popup one-at-a-time, 30 s polling, second offer may appear after first acceptance | **Code verified only** | `OrderBroadcast.tsx:49-129`; `TerminalView.tsx:482` |
| Actual OS/browser push delivery, foreground/background behavior on a real phone | **Not tested** | — |
| Actual wait beyond 16 s; e.g., 5+ minutes or a cron cycle | **Not tested** | — |
| Clicking `Delivered` for solo A while B is still preparing | **Not tested** | — |
| Cancelling one member of a merged pair before dispatch | **Not tested** | — |
| Successful rider-verified pickup code when both stops are ready (atomic dispatch) | **Not tested live** (owner Dispatch path verified) | `verify_pickup_code` SQL reviewed |

---

## 5. Independent verification brief for the next agent

If you are re-testing this behavior independently:

1. **Read the protocol and test plan first.** Follow `docs/plans/2026-12-27-batch-wait-ready-food-TEST-PLAN.md` and project test-plan rules before UI poking or DB writes. Use fresh fixture IDs/name prefix so your rows do not collide.
2. **Avoid accidental push fan-out.** Do not click owner `Accept Order` or `Food Is Ready`, or call `updateOrderStatus` with `preparing`/`ready`, unless you deliberately want to test push: those actions call `scheduleRiderOrderPush`, which reads **every** row in `push_subscriptions` and makes external push calls. For the plain batch-wait test, seed statuses directly and mark the second order ready by direct DB update as was done here.
3. **Confirm current baseline before testing:** owner and rider test fixtures are gone (zero fixture rows remain); dev server is running on port 3000 in the prior session. Mint admin/rider cookies using the existing E2E auth helper (`src/tests/e2e/support/auth.ts`) and `.env` `JWT_SECRET` (`.env` loads before `.env.e2e`; the values differ).
4. **Scope owner pages** with `?q=<fixture-prefix>` because `/admin/orders` and its 15 s poll return only the 50 newest orders.
5. **Be precise about exact UI copy and waiting conditions:**
   - Exact rider waiting text: `Waiting for the restaurant to mark the order ready.`
   - Exact owner dispatch error (server string): `Batch sibling is not ready — trip not dispatched`; the UI prefix observed was `Dispatch failed: `.
   - Exact rider pickup error for a merged-but-not-ready sibling: `Order is not ready to dispatch`.
   - The test plan line 37 has the waiting sentence without “the”; the source and live page include “the”.
6. **High-value checks still untested:**
   - Real push delivery and timing on two orders (verify trigger count, tag per order, whether all registered subscriptions get fanned out, and whether a busy/offline rider device still receives the notification).
   - Long wait beyond one 15 s owner poll interval (e.g., several minutes and across any cron tick) to confirm nothing splits/cancels a merged rider-held batch.
   - Clicking `Delivered` on the solo-dispatched first order while the second is still preparing, including whether the pair card changes or locks.
   - Cancelling one order of a merged pair before dispatch (does the survivor become solo-dispatchable via `dissolveBatchForOrder`?).
   - Rider-verified pickup code path when both stops are ready (should dispatch both atomically).
   - Checking the `Combined · Stop 2 of 2 — tap Dispatch` banner on the stop 1 card (observed in this run; source hard-codes it for every ready combined card).
7. **Cleanup:** delete fixture orders (cascades items/codes), fixture rider, batches, and any unexpected settlement/return rows; verify zero rows remain. Do not delete other data or push subscriptions.

---

## 6. Source map

| Area | Files / references |
|---|---|
| Batch gate constants and formulas | `src/lib/batch.ts:5-12`, `:105-145`, `:151-196` |
| Owner push / push fan-out | `src/lib/riderPush.ts:76-153`, `:201-206`; callers `src/app/actions/ownerActions.ts:204,246`, `src/app/actions/adminActions.ts:315-317` |
| Rider acceptance cap / delay gate / solo accept | `src/app/actions/riderActions.server.ts:269-528` (cap `:379`, OFD guard `:394`, delay gate `:417-481`, accepted_at `:493`) |
| Rider offer query | `src/app/actions/riderActions.server.ts:1046-1230` |
| Rider pickup verification | `src/app/actions/riderActions.server.ts:561-684`; SQL `supabase/migrations/20261106000000_rider_entered_pickup_otp.sql:51-168` |
| Owner dispatch / sibling readiness / batch dispatch | `src/app/actions/ownerActions.ts:250-356` (sibling check `:287-310`) |
| Owner merge held pair / merge gate | `src/app/actions/ownerActions.ts:880-1064` (gate `:1010-1021`) |
| Batch dissolve on cancel | `src/lib/batchDissolution.ts:92-139` |
| Order pickup-code dispatch SQL | `supabase/migrations/20261101000002_order_pickup_codes.sql` |
| Stale-order auto-cancel (unassigned only) | `supabase/migrations/20261122000000_raise_auto_reject_default.sql:80-86` |
| Owner card dispatch/merge/combined banners | `src/components/owner/OrderCard.tsx:175-183`, `:462-495`, `:559`, `:576-588` |
| Rider pair / batch cards and actions | `src/components/rider/TerminalView.tsx:89-135`, `:161-166`, `:208-254`, `:325-427`, `:482` |
| Rider pickup entry UI / waiting copy | `src/components/rider/PickupCodeDisplay.tsx:37,80,86-90,102-107` |
| Rider offer modal / poll | `src/components/rider/OrderBroadcast.tsx:49-129`, `:186` |
| Rider active-order query | `src/lib/riderDashboardRead.ts:264-271` |
| Existing regression tests | `src/tests/unit/actions/ownerActions.test.ts` (sibling-not-ready / F8), `src/tests/unit/actions/verifyRiderPickupCode.test.ts`, `src/components/rider/TerminalView.test.tsx` |

---

## 7. Observed product questions (for discussion; not a fix list)

1. **Merged trip waits with no bound.** When one order is ready and the other is still preparing, merging blocks the ready food from leaving until the kitchen marks the second order ready. Nothing surfaces elapsed wait, a deadline, or a split option. The 10-minute promise buffer is checked only while deciding whether merge is allowed.
2. **Owner’s leverage after a rider accepts both.** The owner cannot stop the rider from accepting the second order; the only owner decision is whether to merge or leave the pair unmerged. If left unmerged, the ready order can go solo while the other waits.
3. **No unmerge.** Once the owner clicks `Merge into 1 trip`, there is no unmerge UI/action; only cancellation-side dissolution paths exist (not live-tested).
4. **“Stop 2 of 2” banner on stop 1.** The combined banner text is hard-coded to “Stop 2 of 2” for every ready batched card; observed on order A whose `batch_index` was 1.
5. **Push fan-out is global.** Code selects all `push_subscriptions` rows with no rider online/active eligibility filter; if live testing confirms, every registered rider device is notified for each preparing/ready transition.
