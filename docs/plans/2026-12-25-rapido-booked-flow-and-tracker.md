# Rapido booked flow + customer tracker — implementation plan (`/loop` runbook)

Status: **COMPLETED** (2026-12-25)
Worktree: `E:\desktop\go4bite\go4bite-code\.claude\worktrees\spec-c` (run every command from here; never `cd` to the main repo)
Branch: `feat/185-owner-orders-redesign`

Canonical requirements: `todo.md` in this worktree.
Visual target: `C:\Users\iamku\AppData\Local\Temp\rapido-board-preview.png` (owner desktop states + customer mobile Rapido OFD state). The board matches `todo.md`; use `.claude/artifacts/refs/*` and `docs/design/references/*` only for surrounding owner/tracker style. Old tracker screenshots showing a map for Rapido are superseded.

---

## Run this in `/loop`

Paste the block below as the `/loop` argument. Use `/loop <prompt>` (self-paced — recommended) or `/loop 10m <prompt>`. Progress lives in **Loop progress** below, so the loop is resumable after compaction or a new session.

```text
Read docs/plans/2026-12-25-rapido-booked-flow-and-tracker.md and execute its Loop protocol to completion. Work only in E:\desktop\go4bite\go4bite-code\.claude\worktrees\spec-c (branch feat/185-owner-orders-redesign). Preserve existing uncommitted changes; never reset/overwrite them or use bare git stash. Do not commit or push unless I ask. Each iteration: pick the first unchecked item in "Loop progress", implement it, verify it with targeted behavioral tests (and visual capture when UI changed), tick it with evidence, and update this doc. Do not claim completion from lint/static/source-regex checks alone. End the loop only when every "Definition of Done" box is checked and all verification criteria pass, or when blocked on something only I can do — then report the blocker and what was verified.
```

One-shot fallback (no `/loop`): send the same prompt as a normal message.

### Loop protocol

1. Read this plan, `todo.md`, and `git status` first. Do not re-derive decisions from git history.
2. Run at most one checklist item per iteration, then tick it in **Loop progress** with evidence (command summary / screenshot filename). Never tick an item you did not verify.
3. Preserve existing uncommitted work in this worktree. Do not reset, checkout, overwrite, or use bare `git stash` (shared stash stack). Do not commit/push/open a PR unless asked.
4. After source/UI changes: `npm run typecheck`, `npm run lint`, and targeted Vitest files for touched components. After flow/state changes: targeted integration and/or Playwright E2E. After visual changes: capture and inspect screenshots against the board.
5. Keep the dev server alive across iterations when possible. If a UI state needs a fresh DB fixture, use uniquely prefixed seeded rows and clean them up.
6. If the same failure blocks two consecutive iterations, stop and report the blocker instead of looping.

---

## Scope and non-negotiables

- No DB migration. `orders.rapido_booked_at` and the actions/RPCs already exist:
  - `bookForRapido`, `unbookRapido`, `dispatchOrder` in `src/app/actions/ownerActions.ts`
  - `dispatch_pickup_order` RPC
  - 2-hour sweep `auto_complete_stuck_orders()` for riderless Rapido OFD orders
  - rider offer/accept filters `rapido_booked_at IS NULL`
- No new external API calls; QR/drop URL stays local signed token.
- Explicitly out: `rapido_tracking_url`, any DB migration, drop-page textbox/redesign, in-app customer tracking link, WhatsApp helper.
- Keep all existing outer-card actions and gating: KOT, Bill, Unable to fulfil/cancel, Food Is Ready, Dispatch (except hidden while Rapido-booked), Delivered, print gating via `onPrintKot`/`onPrintBill`.
- No changes to `src/lib/razorpay.ts` or auth.

---

## Desired behavior

### Owner flow

1. **Preparing/ready, no rider:** yellow `Rapido` opens the panel only. Nothing is saved; card stays red.
2. **Panel pre-book:** QR + one-word `Booked` button beside it + helper line. No `Get Address`, tracking-link paste/input, WhatsApp send, or pre-booking `Dispatched`.
3. **Tap `Booked`:** `rapido_booked_at` set. Card turns green with `PREPARING · RAPIDO` or `READY · RAPIDO`; rider strip becomes green `Rapido booked` (View note: `No in-app rider — handled via Rapido.`). Card control becomes plain yellow `Booked` (toggles panel); `Unbook` is a small secondary action inside the panel; Undo toast stays.
4. **Panel post-book:** QR stays; declare button becomes non-clickable `✓ Booked`; green `Dispatched` appears — disabled while preparing with “Mark Food Is Ready first”, enabled once ready. Footer `Dispatch` is hidden while Rapido-booked. All other footer buttons remain.
5. **Unbook (inside panel, before dispatch only):** reverses to red, returns order to rider pool, Undo toast; server still rejects unbooking after OFD.
6. **`Dispatched` (ready only):** calls `dispatchOrder`; card becomes blue OFD with `Dispatch` + `Rapido` chips, `Rapido • Out for Delivery`, `Delivered` active, no `Override`.
7. **Delivered:** owner tap or 2-hour sweep; OFD `Delivered` behavior unchanged for riderless orders.
8. **Drop page:** unchanged, except QR TTL becomes 30 minutes (`600 → 1800` seconds).

### Customer tracker (Rapido OFD only)

- Trigger: `rapido_booked_at` set **and** `order_status === 'out_for_delivery'`. Rapido-booked-but-ready and delivered states remain as they are today.
- No map layer at all: no `Show Live Map`, `LiveRiderMap`, floating cancel, recenter, waiting/unavailable, recalibrating; no ETA/timer; no stepper/progress; no delivery-code card; no rider name/phone; no WhatsApp copy; no location polling.
- Map background slot becomes decorative art only: simple flat scooter rider on a road, red/white/pale-grey palette; inline SVG/CSS/framer-motion; `aria-hidden`, `pointer-events-none`, static under reduced motion; no text, pins, route line, or timer.
- White rounded card with thin grey outline, exact copy:
  - Label: `DELIVERY PARTNER` (small grey uppercase)
  - Heading: `Arriving via Rapido`
  - Body: `Your order is coming by Rapido.`
  - Body: `Check your SMS from Rapido for the tracking link and delivery OTP. Share the OTP only after you receive the parcel.`
- White cancel box, exact copy:
  - Heading: `Need to cancel?`
  - Body: `Your order is out for delivery with Rapido. Cancelling may retain the delivery fee and food GST.`
  - White `Cancel order` button; preserve cancel preview/confirm flow and link-viewer behavior.
- Keep red `Call Restaurant` button and order summary below.
- Delivered screen unchanged when status flips to delivered.

---

## File-by-file changes

### `src/components/owner/RapidoDispatch.tsx`

- Remove `buildTrackingWaUrl` export and all tracking-link/WhatsApp/`Get Address` UI.
- Yellow `Rapido` click opens panel only; must not call `onBookRapido` or write `rapido_booked_at`.
- `RapidoPanel`:
  - Pre-book: mint QR via `createRapidoDropUrl`; show QR + `Booked` button beside it + helper line. `Booked` calls `onBookRapido`.
  - Post-book: `✓ Booked` non-clickable; green `Dispatched` calls `onDispatch`; disabled while `orderStatus === 'preparing'` with “Mark Food Is Ready first”; enabled when `ready`.
  - `Unbook` inside panel only (while booked, before dispatch) as small secondary action; calls `onUnbookRapido`.
  - Keep loading/error/retry/expired/New QR states and expiry polling.
- Card control after booking: plain yellow `Booked` toggling panel; no inline `Unbook` beside it.
- Add `onDispatch` prop; keep `layout` (`inline`/`grid`) behavior.
- Keep ineligible fallback for confirmed/rider-assigned orders (no QR, no booking/dispatch/tracking actions) unless the user explicitly asks to remove it.

### `src/components/owner/OrderCard.tsx`

- Extend `getHeaderTheme` with Rapido-booked staged branch: green band, pill `PREPARING · RAPIDO` / `READY · RAPIDO`.
- `isRapidoBooked = !!order.rapido_booked_at`.
- Header chips: keep `Rapido` when booked; keep existing OFD `Dispatch`/`Rider verified` logic.
- Pass `isRapidoBooked` and `onDispatch={handleDispatch}` to `RapidoDispatch`; render Rapido slot only for non-OFD as today.
- Footer conditions:
  - confirmed: KOT + Accept (unchanged)
  - preparing: KOT + Food Is Ready + Unable to fulfil/cancel (unchanged)
  - ready: Bill + Dispatch + Unable to fulfil/cancel, **hide Dispatch when Rapido-booked**
  - OFD: Bill + Delivered (+ Override only if `rider_id`), unchanged
- Preserve KOT/Bill print gating exactly.

### `src/components/owner/RiderPanel.tsx`

- Add `isRapidoBooked` prop.
- Staged + booked: green `Rapido booked` strip, Bike icon, Eye/View, expanded note exact: `No in-app rider — handled via Rapido.` No rider fetch.
- Keep pickup-code + Rapido grid row (`pickup-rapido-row`).
- OFD + booked: blue status box reads `Rapido • Out for Delivery` instead of rider/`Not assigned` line.

### `src/components/owner/OwnerDashboardClient.tsx`

- Keep optimistic `handleBookRapido`/`handleUnbookRapido` rollback and `Rapido booking removed`/Undo toast behavior.
- In `handleFoodReady`, on success immediately update local order to `ready` (use returned data if available) so an open panel’s `Dispatched` enables without waiting for the 15 s poll. Keep failure path.
- Reconcile `rapido_booked_at` from server result where available; do not alter poll cadence.

### `src/lib/rapidoDropToken.ts`

- `RAPIDO_DROP_TTL_SECONDS = 1800`. Update comments/existing TTL expectations.
- Drop page and token audience/scope unchanged.

### `src/components/OrderTracker.tsx` + new `src/components/owner/...` or `src/components/RapidoRoadScene.tsx`

- Keep `isRapidoDelivery = !!rapidoBookedAt && status === 'out_for_delivery'`.
- For `isRapidoDelivery`: render decorative road scene into fixed background map portal; do not render map layer/controls/floating cancel; no ETA/stepper/rider/code/WhatsApp; render exact Rapido card and cancel box copy; preserve cancel preview/confirm and link-viewer behavior.
- For non-Rapido OFD and Rapido booked-but-ready: existing screens unchanged.
- `src/app/track/order/[id]/page.tsx` delivered branch unchanged; `TrackerSheet` unchanged unless visual pass requires spacing adjustment.

---

## Loop progress

### M1 — Owner flow mechanics
- [x] `RapidoDispatch.tsx`: open-only Rapido; QR + `Booked`; remove tracking/Get Address/pre-book Dispatched; post-book `✓ Booked`, green `Dispatched`, in-panel `Unbook`; TTL consumed correctly.
- [x] `OrderCard.tsx`: green Rapido header pill; plain `Booked` control; hide footer `Dispatch` while booked; keep all other actions.
- [x] `RiderPanel.tsx`: green `Rapido booked` strip/note; `Rapido • Out for Delivery`.
- [x] `OwnerDashboardClient.tsx`: wire `onDispatch`; immediate ready update from `handleFoodReady`; optimistic book/unbook/dispatch error handling intact.
- [x] `rapidoDropToken.ts`: TTL 1800 s.

### M2 — Customer Rapido OFD tracker
- [x] Remove map layer/controls/ETA/stepper/code/WhatsApp/rider UI for Rapido OFD.
- [x] Add decorative reduced-motion-safe rider-on-road background scene.
- [x] Exact partner card copy + cancel box copy; keep Call Restaurant and cancel flow.

### M3 — Behavioral tests and E2E
- [x] Owner RTL/unit tests updated and passing (`RapidoDispatch.test.tsx` 15/15, `OrderCard.test.tsx` 31/31, `RiderPanel.test.tsx` 6/6, `OrderCardLiveDesign.test.tsx` 9/9, `OwnerDashboardRedesign.test.tsx` 12/12).
- [x] Tracker RTL/unit tests updated and passing (`order-tracker-rapido.test.tsx` 7/7, `OrderTracker.test.tsx` 26/26, `OrderTracker.etaProp.test.tsx` 3/3, `OrderTracker.recalibrating.test.tsx` 7/7).
- [x] TTL unit tests updated; DB integration tests for book/unbook/dispatch/rider pool added and passing (`rapidoDropToken.test.ts` 9/9, `rapidoDropActions.test.ts` 8/8, `rapido-lifecycle.test.ts` 3/3, `ownerActions.test.ts` 159/159, `riderActions.test.ts` 139/139, `riderAcceptOrder.test.ts` 2/2).
- [x] Playwright Rapido E2E added/updated and passing (`rapido-delivery-journey.spec.ts` 2/2, `owner-orders-redesign.spec.ts` 1/1); seeded rows cleaned up.

### M4 — Visual comparison loop
- [x] Owner desktop screenshots captured (red pre-book panel, booked preparing, booked ready, blue OFD) and compared against board (`01`–`04`, `VIS-RPD-*` cleaned up with `LEFTOVER_VIS_RPD 0`).
- [x] Customer mobile screenshots captured (390×844 peek + expanded + delivered) and compared against board (`05`–`07`).
- [x] Visual differences fixed/rechecked until match (first capture matched board colors, layout, QR, road scene, and copy cleanly).

### M5 — Final gates and cleanup
- [x] `npm run verify:spec` passes (or build/unit run separately if killed by memory pressure) (`lint`, `typecheck`, `verify:static` 19/19, `vitest run --maxWorkers=2` 438/438 files / 4205/4205 tests, `next build` all passed).
- [x] Targeted integration + Playwright specs pass (`rapido-lifecycle.test.ts` 3/3; `rapido-delivery-journey.spec.ts` 2/2 + `owner-orders-redesign.spec.ts` 1/1).
- [x] No seeded DB rows, stray screenshots, or test scripts left in repo; existing uncommitted work preserved (`DB_LEFTOVERS { 'E2E-RPD-%': 0, 'VIS-RPD-%': 0, 'IT-RAPIDO-%': 0, 'E2E-ORS-%': 0 }`).

---

## Behavioral verification criteria

These must pass before exit — lint/static/source-regex checks alone are not proof.

### A. Owner unit/RTL

Files: `src/tests/unit/components/RapidoDispatch.test.tsx`, `OrderCard.test.tsx`, `owner/OrderCardLiveDesign.test.tsx`, `owner/RiderPanel.test.tsx`, `owner/OwnerDashboardRedesign.test.tsx`.

1. **Open ≠ book:** clicking yellow `Rapido` opens panel and calls `createRapidoDropUrl`, but `bookForRapido` is not called; no `rapido_booked_at`; removed controls (`rapido-get-address`, tracking input, WhatsApp link, pre-book `Dispatched`) absent.
2. **Booked click:** clicking `Booked` calls `bookForRapido` once; order turns green with `PREPARING · RAPIDO`; toast includes working Undo; Undo calls `unbookRapido` and restores red.
3. **Failure/race:** rejected `bookForRapido` rolls card back to red, shows inline error, no false success; double-click sends one mutation. Ineligible panel (confirmed/rider-assigned) has no QR/booking actions.
4. **Booked panel/controls:** yellow control is plain `Booked` and toggles panel; panel shows `✓ Booked`, green `Dispatched`, small `Unbook`; `Unbook` is not on card control.
5. **Ready gating:** while preparing, `Dispatched` disabled with “Mark Food Is Ready first”; clicking real `Food Is Ready` updates order to ready and enables `Dispatched` immediately (not only after poll); clicking fires `dispatchOrder` once.
6. **Dispatch failure/success:** failure leaves green ready card with error; success transitions to blue OFD, removes panel, shows `Dispatch` + `Rapido` chips, `Rapido • Out for Delivery`, active `Delivered`, no `Override`.
7. **Unbook:** inside panel calls `unbookRapido`, restores red/unassigned and rider-pool eligibility; failure keeps booked state + error; after OFD action rejects and no Unbook UI exists.
8. **Outer-button retention:** assert each state renders existing actions — confirmed: KOT + Accept; preparing booked: KOT + Food Is Ready + Unable to fulfil; ready booked: Bill + Unable to fulfil, no Dispatch; ready unbooked: Bill + Dispatch; OFD: Bill + Delivered. Verify KOT/Bill handlers still fire while panel is open.
9. **Header/strip:** red unassigned; green booked with correct pill; blue OFD; no `Unassigned` once booked; `Rapido booked` View expands to exact note.

### B. Customer tracker tests

Files: `src/tests/unit/order-tracker-rapido.test.tsx`, plus existing map-gate/layout/cancel suites.

1. Exact copy renders: `DELIVERY PARTNER`, `Arriving via Rapido`, both body lines; no WhatsApp link/text.
2. No map at all: no `Show Live Map`, no `LiveRiderMap`, no floating cancel, recenter, waiting/unavailable, recalibrating; `getRiderLocationForOrder` never called (advance timers ≥30 s).
3. No ETA/timer, no stepper/progress, no delivery-code card or rider name/phone.
4. Decorative scene exists in background slot, `aria-hidden`, `pointer-events-none`, no text; static under `prefers-reduced-motion: reduce`; no map/pins/route line.
5. Cancel block: exact Rapido wording, white `Cancel order`, red `Call Restaurant`; confirm flow invokes `onCancel`; copy never says “being prepared” or mentions a rider; link-viewer behavior preserved.
6. Boundaries: Rapido booked + ready keeps existing ready screen; non-Rapido OFD keeps map/ETA/stepper/delivery flow; delivered branch unchanged; cancelled flow unchanged.
7. Existing map-gate/tracking-layout suites stay green.

### C. Server/action and hosted-DB integration

- TTL: token valid at 1,799 s, expired after 1,800 s; `rapidoDropActions` `expiresAt` reflects 30 minutes; drop page works within window and rejects after expiry.
- Extend `src/tests/integration/orders/owner-lifecycle.test.ts` (or new Rapido integration file with cleanup):
  - `bookForRapido` sets `rapido_booked_at` on preparing/ready no-rider order; rejects assigned rider, already booked, wrong status.
  - Rider availability excludes booked order and includes it again after `unbookRapido`.
  - `unbookRapido` clears before OFD; rejects after OFD and leaves flag intact.
  - `dispatchOrder` on booked ready order moves to OFD, preserves `rapido_booked_at`, closes pickup code; owner delivery mark succeeds afterward.
  - Tests clean up only their own rows; no schema migration.
- Confirm existing `ownerActions.test.ts` / `riderActions.test.ts` auth and rider-pool filtering coverage stays green.

### D. Playwright E2E

File: new `src/tests/e2e/rapido-delivery-journey.spec.ts`; update `src/tests/e2e/owner-orders-redesign.spec.ts`.

Use unique fixture prefix and real hosted DB:
1. Owner opens Rapido panel → DB `rapido_booked_at` still null; card stays red; screenshot.
2. Click `Booked` → DB flag set; green `PREPARING · RAPIDO`; strip `Rapido booked`; panel shows `✓ Booked`, disabled `Dispatched`, `Unbook`; outer KOT/Food Is Ready still visible; screenshot.
3. Click `Food Is Ready` → DB ready; header `READY · RAPIDO`; `Dispatched` enabled; `Bill` visible; footer `Dispatch` hidden; screenshot.
4. Click `Dispatched` → DB OFD; blue card, `Dispatch` + `Rapido` chips, `Rapido • Out for Delivery`, `Delivered` active, no `Override`; panel gone; screenshot.
5. Open customer tracker with signed session → assert SMS copy, no map/stepper/ETA/code/rider, decorative scene present, cancel copy exact, back arrow/status/order number/Call Restaurant present; mobile 390×844 screenshot (normal + reduced-motion static check); no console errors.
6. Click `Delivered` → DB delivered; customer view shows existing delivered screen; cleanup seeded rows.
7. Separate E2E or step for in-panel `Unbook`: book → open panel → Unbook → DB cleared, card red, control back to `Rapido`; after dispatch, Unbook unavailable/rejected.
8. Update old Rapido coverage in `owner-orders-redesign.spec.ts` (no longer books on first click, no `Get Address`).

### E. Visual acceptance against reference board

- Owner desktop screenshots at 1440×900 for red pre-book panel open, booked preparing, booked ready, blue OFD:
  - Computed header colors: red `rgb(214, 72, 71)`, green `rgb(51, 139, 89)`, blue `rgb(37, 99, 235)`; yellow control `#FFD400` with black text.
  - QR visible/non-empty; `Booked`/helper alignment; white cards; green strip; no overlap/clipping; footer actions match state rules.
- Customer mobile screenshots at 390×844 (sheet peek + expanded):
  - Road scene visible in map area; no pins/routes/timer/text; white Rapido card and cancel box match board; red Call Restaurant and summary remain; no horizontal scroll; delivered screenshot unchanged.
- Loop must inspect captured images, not only DOM/CSS assertions.

### F. Final gates

- Per iteration: targeted Vitest files + `npm run typecheck`.
- Once at finish: `npm run verify:spec` (lint + typecheck + verify:static + full unit + build) and targeted integration + Playwright specs. If a combined run is killed by memory pressure, run `build` and unit separately.
- Confirm no seeded fixtures/screenshots/test scripts left in repo; existing uncommitted changes preserved.

---

## Definition of Done

- [x] All M1–M5 progress items checked with evidence.
- [x] Owner flow matches all four board states; outer buttons preserved.
- [x] Customer Rapido OFD has no map/ETA/stepper/rider/code/WhatsApp, has decorative scene, exact copy, working cancel and delivered transition.
- [x] QR TTL is 30 minutes; drop page otherwise unchanged.
- [x] No DB migration; no tracking URL/WhatsApp helper added.
- [x] Behavior tests, integration tests, E2E, and visual comparison all pass.
- [x] Worktree remains uncommitted/clean of temporary fixtures; existing changes preserved.
