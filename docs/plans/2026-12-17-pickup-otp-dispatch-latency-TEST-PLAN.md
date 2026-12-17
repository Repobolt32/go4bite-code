# Owner review item 8 — pickup OTP verify & owner dispatch latency — TEST PLAN

Date: 2026-12-17
Goal: Reproduce review-testing.md item 8 on the live deployed app + test phone: rider pickup OTP verification (~20 s reported) and owner manual dispatch (35+ s reported).

## Canonical source

- Rider APK `com.resto.rider` (Capacitor WebView) loads `https://go4bite.vercel.app/rider` (`CAPACITOR_SERVER_URL`).
- Pickup verify: `src/components/rider/PickupCodeDisplay.tsx` (`PickupCodeEntry`) → `verifyRiderPickupCode` (`src/app/actions/riderActions.server.ts:590`) → `verify_pickup_code` RPC → loop `await ensureOrderRoutePolyline(id)` (`src/lib/orderRoute.ts` → `fetchRoutePolyline` → Google Compute Routes, 8 s `AbortSignal.timeout`).
- Owner dispatch: `/admin/orders` (`OwnerDashboardClient.handleDispatch`, line 234) → `dispatchOrder` (`src/app/actions/ownerActions.ts:227`) → `dispatch_pickup_order` RPC → loop `await ensureOrderRoutePolyline(id)`.
- Prior diagnosis (same day): phone WebView network-stack queue stalls delay requests 8–75 s before `sendStart` (`docs/plans/2026-12-17-rider-apk-nav-latency-TEST-PLAN.md`).
- DB: hosted Supabase from `.env` (`NEXT_PUBLIC_SUPABASE_URL`), the same project the phone app's dicky session lives in.

## Fixture

- Rider on phone: `dicky`, id `de62ddd9-3470-4a03-9238-2778f34a5722`, online+active.
- Phone: OnePlus CPH2487, wireless adb serial `192.168.29.67:42645`, app pid `29859`, WebView devtools socket `webview_devtools_remote_29859`.
- Fixture orders (service-role insert, marker prefix `ITEM8-<ts>`, customer phone `99...`):
  - **P1..Pn** (pickup): `order_status='ready'`, `rider_id` = dicky, `payment_method='cod'`, `payment_status='pending'`, lat/lng = resto+east offset, `route_polyline=NULL` first run; `order_pickup_codes` row with a known 4-digit code (hash + sealed via repo helpers / same HMAC+AES format).
  - **D1..Dn** (dispatch): same but `rider_id` = dicky for one run (rider-assigned manual dispatch), plus one run with `route_polyline` pre-set (non-null) to isolate non-Google server time.
- Owner browser: Playwright Chromium (desktop) on `/admin/orders?q=ITEM8-<ts>` with admin cookie minted via `jose` + `JWT_SECRET`/`admin_session_state`.
- Fixture orders use distinct customer names visible in UI/DB only; exact IDs recorded in Results.

## Expected numeric values / pass-fail per step

| Step | Measurement | Expected (healthy) | Reproduced (bad) |
|---|---|---|---|
| 1 | `adb devices -l` + app pid + devtools socket | device + pid + socket | missing = blocked |
| 2 | Rider app foreground, dashboard shows fixture order `pickup-code-entry` | order visible ≤ 15 s after insert (10 s poll) | not visible > 30 s |
| 3 | **Pickup on phone**: tap Confirm pickup → pending spinner clears / success state (DB flip is early; UI waits for action return) | ≤ 1.5 s | ≥ 5 s (record exact; reported ~20 s) |
| 4 | Same request CDP timing: `sendStart` delay vs request start, server response duration | sendStart < 100 ms; total < 1.5 s | sendStart delay ≥ 2 s (WebView stall) or server ≥ 5 s (action wait) |
| 5 | **Owner dispatch on PC**: click Manual dispatch → success toast / action response | ≤ 1.5 s | ≥ 5 s (record exact; reported 35+ s) |
| 6 | Dispatch server action duration: route-polyline NULL order vs pre-set order | both ≤ 1.5 s | NULL order much slower = Google route wait |
| 7 | DB after each action | status `out_for_delivery`, `pickup_otp_verified_at` set, code closed | unchanged on success = bug |

## Steps

1. Write fixture rows (orders + order_pickup_codes) via service role; record IDs.
2. Phone: `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`; Playwright `chromium.connectOverCDP('http://127.0.0.1:9222')`; bring app to foreground (`monkey -p com.resto.rider ...`); locate page at `/rider/dashboard`.
3. Enable CDP `Network`; capture `Network.requestWillBeSent`/`responseReceived`/`loadingFinished` for `POST /rider/dashboard` (next-action) around the pickup tap.
4. On phone page: wait for `#pickup-code-<orderId>`, fill known code, record `t0 = performance.now()` immediately before clicking Confirm pickup; poll DOM for success (button spinner gone / input gone / `pickup-code-entry` gone / error text); record `t1`.
5. Read DB order status. Repeat P2 (fresh order) if useful to observe variance, at most 2 pickup runs.
6. PC: create owner browser context with admin cookie; goto `/admin/orders?q=ITEM8-<ts>`; find card `ITEM8-...`, click `Manual dispatch`; record `t0`/success toast `t1`; capture action network timing; poll DB to `out_for_delivery`.
7. Run D2 with `route_polyline` preset and compare.
8. Optional: direct from-PC timing of Google Routes for the same coords (1 call) for reference.

## Write risk

- Live DB: inserts/deletes of fixture orders, order items, pickup codes (service role, scoped to `ITEM8-` customer names/known IDs). No changes to existing rows/settings/riders.
- Real pickup code verify / dispatch transitions those fixture orders to `out_for_delivery`; Google Compute Routes called once per fresh order (billable, existing endpoint, unavoidable to reproduce the reported wait).
- Phone: no settings/permissions cleared; no login/logout; only the fixture order's pickup code is entered. Existing dicky orders: none active. Unassigned-order broadcast modal avoided by assigning fixture orders to dicky.
- PC browser: ephemeral Playwright context; minted admin token valid 1 h (not printed).

## Cleanup

- Delete fixture orders by ID (order_items, order_pickup_codes if not cascaded, orders); delete any fixture customers by phone if created.
- `adb forward --remove tcp:9222`; close CDP/Playwright contexts; leave app foregrounded on Terminal tab.
- Refresh owner dashboard query or close context. No repo/source changes besides this test plan's Results.

## Results

Date: 2026-12-17 ~22:50–23:15 IST. Phone `192.168.29.67:42645` (CPH2487, Android 16, WebView `159.0.8154.58`, app pid `29859`), signed in as `dicky` (`de62ddd9-3470-4a03-9238-2778f34a5722`). Live app `https://go4bite.vercel.app`; hosted Supabase from `.env`. Owner browser: headless Chromium (Playwright) with minted admin cookie. No source/config change.

| Step | Result | Verdict |
|---|---|---|
| 1 | Device listed; app pid 29859; devtools socket present | PASS |
| 2 | Fixture pickup order visible in rider app after 10 s poll / reload | PASS |
| 3 | **Pickup P1** (`ec3d1218-…`, route_polyline NULL, code 4821): click → pickup entry gone **55,524 ms** | **REPRODUCED** (reported ~20 s) |
| 3b | **Pickup P2** (`4cc75971-…`, route_polyline NULL, code 9157): click → gone **724 ms** (healthy baseline) | PASS (intermittent) |
| 4 | P1 CDP: verify POST only issued at click+**53,916 ms**; server action 450 ms; `sendStart` 2.1 ms after fetch call, headers 424 ms. P2: POST at click+6 ms, 479 ms total, all `sendStart` < 10 ms | Stall before request send / action queue |
| 5 | **Dispatch D1** (`2786b295-…`, route NULL): Manual dispatch click → success toast **22,299 ms** (DB `out_for_delivery` at click+22,175 ms) | **REPRODUCED** (reported 35+ s) |
| 5b | **Dispatch D2** (`58de8f07-…`, route_polyline preset): click → toast **1,896 ms** | PASS (intermittent) |
| 6 | D1: `dispatchOrder` POST only issued at click+**21,855 ms**; preceding `getRiderInfoById` POST sat `sendStart` **19,361 ms** before being sent (total 19,676 ms); dispatch itself 386 ms. D2: no stall; dispatch POST at click+1,556 ms after ~8 queued actions, 264 ms itself | Action queue blocked by stalled request |
| 7 | DB: both dispatched orders `out_for_delivery`, `pickup_otp_verified_at`/`route_fetched_at` set; codes closed (`closed_by` rider/owner) | PASS |

### Root-cause measurements

- Server-side work is small in every run: pickup verify action 450–479 ms; dispatch action 264–386 ms; Google route fetch + store **185 ms** (P1: `pickup_otp_verified_at` 17:35:34.435 → `route_fetched_at` 17:35:34.620) and **168 ms** (D1: 17:38:07.094 → 17:38:07.262). The research note's "Google Routes blocks OTP/dispatch" explains only the ~0.2 s inside the action, not the 20–55 s waits.
- The wait is **before the request is sent**:
  - Phone P1: `verifyRiderPickupCode`'s `fetch` was not even invoked until **53.9 s** after the click (in-page `fetch` patch; CDP `requestWillBeSent` at click+53.9 s, `sendStart` 2.1 ms). The verify action sat behind a previously in-flight dashboard poll that was stalled in the WebView network stack (same signature as `docs/plans/2026-12-17-rider-apk-nav-latency-TEST-PLAN.md`; the holding request began before CDP `Network.enable`, so its own timing was not captured).
  - Desktop D1: `getRiderInfoById` (RiderPanel lookup) waited **19,361 ms** between `requestTime` and `sendStart`; the click's `dispatchOrder` could not start until that settled.
- **Next.js 16.4.6 serializes client actions**: `node_modules/next/dist/client/components/app-router-instance.js` (`runRemainingActions` / `actionQueue.pending`) runs one action at a time — every Server Action call (polls: dashboard 10 s, owner orders 15 s, `getRiderInfoById`, `getOrderPickupCode`, etc.) queues behind any in-flight action. A single stalled background poll therefore freezes the next pickup-verify / dispatch click for the full stall.
- Intermittent: healthy runs P2 (0.72 s) and D2 (1.90 s, route preset) had no >10 ms `sendStart` delays; repeated runs needed to catch a stall.

### Diagnosis loop — deterministic amplifier proof (diagnosing-bugs)

Harness `loop-queue.cjs` (temp dir, not repo): creates fixture `ITEM8-queue-*` (ready, rider dicky, route preset), opens `/admin/orders?q=<fixture>` in headless Chromium with admin cookie, holds ONE matching request before it is sent for `delayMs` via Playwright `page.route`, then clicks Manual dispatch and measures click→toast. CDP timing + in-page fetch patch capture every POST.

| Command | Held request | Click→toast | Verdict |
|---|---|---|---|
| `loop-queue.cjs 5000 none 5000` | none (control) | 1,993 ms | GREEN |
| `loop-queue.cjs 2000 action 5000` | first background Server Action POST (`next-action` header) | 3,958 ms | dose response (+1,965 ms) |
| `loop-queue.cjs 5000 action 5000` | first background Server Action POST | 6,884 ms | RED (+4,891 ms) |
| `loop-queue.cjs 5000 action 5000` (run 1) | first background Server Action POST; 3rd queued POST then hit a natural **19,580 ms** fetch stall | 26,005 ms | RED |
| `loop-queue.cjs 5000 get 5000` | first RSC prefetch GET (`_rsc=…`) | 5,947 ms | RED via connection setup |

- Control: the 9 Server Action POSTs on `/admin/orders?q=…` ran **strictly one at a time** — starts at click+91.6, +217.6, +681.5, +867.9, +1,072.6, +1,270.6, +1,498.5, +1,650.3, +1,994.0 ms; each begins where the previous response ends (125–463 ms each). Manual dispatch ran 8th; a healthy click already pays ~1.5–2.0 s of queue drain.
- Action-hold: dispatch POST was not invoked until the held action resolved; toast − baseline ≈ hold (2 s → +1.97 s; 5 s → +4.89 s).
- GET-hold: the 7th queued POST opened a new h2 connection (`reused=false`) whose connect took ~3,754 ms; the queue forwarded that delay to the dispatch toast too.
- Background actions identified from response bodies on a fresh owner page: `getOrdersForOwner` (order array / 12 KB RSC payload), `getBatchRecommendations` (`ordersUsed`, `planId`), `getRiderInfoById` (`{name,phone,is_online}`), `getOrderPickupCode` (`{code}`), `getLostBatchAlerts` / `getPendingReturnOrderIds` (`{success:true,data:[]}`).

### Ranked hypotheses (Phase 3)

1. **H1 — Next action-queue serialization amplifies any stalled background request (proven).** Prediction: holding one background action for D ms delays dispatch ≈ D ms; non-action requests do not share the queue. Confirmed by table; dispatch action itself 150–280 ms, Google route ensure 168–185 ms.
2. **H2 — TCP retransmission timeout on reused h2 to the Vercel edge (natural trigger; unproven).** Prediction: netlog shows TCP retransmit/RTO around the stall; `sendStart` delayed while server answers ~150–200 ms once bytes arrive; durations cluster ~19 s (D1 19,361 ms; loop run 1 19,580 ms).
3. **H3 — Chromium connection-group/socket scheduling stall (natural trigger; unproven).** Prediction: netlog shows request waiting for socket/stream, not TCP retries. GET-hold run showed a 3,754 ms fresh-connect stall.
4. **H4 — Android/ColorOS `wlan0` link flap freezes WebView network stack (phone only; cannot explain desktop D1).**
5. **H5 — Server-side slowness (Google Routes / Supabase) — rejected: 168–185 ms route store, 264–479 ms actions.**

### Cleanup

- Deleted fixture orders (`ec3d1218-…`, `2786b295-…`, `58de8f07-…`, `4cc75971-…`) + their `order_items` / `order_pickup_codes`; verified 0 leftover `ITEM8-*` orders, 0 leftover pickup codes, dicky 0 active orders.
- `adb forward --remove tcp:9222` (forward list empty); Playwright contexts closed; phone left on Terminal tab signed in as dicky.
- No repo source/config changes; no phone settings changed.
