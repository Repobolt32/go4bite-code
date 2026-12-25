# Owner Orders Redesign (#185) — Integration + E2E TEST PLAN

Date: 2026-12-24
Goal: Verify the spec #185 server reads and the #202 owner Orders browser journey against the hosted Supabase project configured in `.env`, with seeded, uniquely scoped fixtures and full cleanup.

## Canonical source

- Spec #185 and tickets #195–#203 (`docs/agents/current-work.md` frontier)
- Reads: `src/lib/ownerOrdersRead.ts`, `src/lib/cancelledOrdersRead.ts`, `src/lib/completedOrdersRead.ts`, `src/lib/ownerDashboardRead.ts`, `src/app/api/admin/orders/route.ts`
- Owner cancel: `src/app/actions/ownerOrderCancelActions.ts`
- UI: `src/components/owner/OwnerDashboardClient.tsx`, `OrderCard.tsx`, `CancelledOrdersSection.tsx`, `CancelledOrderCard.tsx`, `ReturnControl.tsx`, `ReturnOtpPanel.tsx`, `RiderPanel.tsx`, `RapidoDispatch.tsx`, `CompletedOrdersTable.tsx`
- Rapido Drop: `src/app/actions/rapidoDropActions.ts`, `src/app/drop/[token]/page.tsx`, `src/components/RapidoDropActions.tsx`
- Design references: `docs/design/references/owner-orders-dashboard.jpg`, `docs/design/references/owner-cancelled-cards.jpg`

## Fixture

All integration/E2E rows are created at runtime by the automated specs and registered for teardown. Exact UUIDs are recorded in the Results section after each run.

- **Integration read fixture** (`src/tests/integration/orders/owner-orders-reads.test.ts`)
  - Unique tag: `IT-READ-<suffix>` (`suffix = base36 timestamp + 4 random digits`).
  - Active cap fixture: 52 non-confirmed active orders (`preparing`/`ready`/`out_for_delivery`, `IT-READ-<suffix> ACTIVE 00..51`) with future `created_at` plus 1 newer cancelled row (`IT-READ-<suffix> CANCELLED NEWER`); a released `confirmed` fixture (`IT-READ-<suffix> CONFIRMED RELEASED`) is seeded separately.
  - Cancelled default fixture: `IT-READ-<suffix> BASE PENDING/QUEUED/PROCESSING/FAILED/SETTLED ONLINE/SETTLED COD/DELETED/ACTIVE`; pending-return row linked to an `IT-READ-<suffix>-RIDER` + pending `order_returns`.
  - Cancelled search fixture: 17 rows `IT-READ-<suffix>SRCH CUST 00..16`, friendly ids `IT-READ-<suffix>-F00..F16`, plus old settled row `IT-READ-<suffix>SRCH OLD` (`friendly_id IT-READ-<suffix>-OLD`, 30 days old) and one deleted search row.
  - All Orders fixture: `IT-READ-<suffix> ALL DELIVERED/SETTLED COD/SETTLED ONLINE/UNRESOLVED/DELETED/OLD DELIVERED`, 17 same-timestamp pagination rows `IT-READ-<suffix>PAGE ORDER 00..16`.
  - Fingerprint fixture: `IT-READ-<suffix> FP PENDING` with pending return + rider, then `IT-READ-<suffix> FP QUEUED`.
  - Route fixture: `IT-READ-<suffix>-ROUTE`.
- **E2E spec fixture** (`src/tests/e2e/owner-orders-redesign.spec.ts`)
  - Unique prefix: `E2E-ORS-<suffix>` used in customer names, friendly ids, and `?q=E2E-ORS-<suffix>` scoping.
  - Seeded orders (5 actual; fallback not needed): one eligible online `preparing` paid order for owner cancel (total 250, no Razorpay payment id so refund queues); one `cancelled` online order with `order_returns.status='pending'` and rider for the penalized handoff (total 240, cap 200); one `preparing` COD unassigned order for Rapido book/unbook + Drop Page link (total 180); one delivered COD order inside the default 7-day window (total 210); one settled COD cancelled order (total 130); plus one rider and phone/name resources registered in `resources`.
  - All rows carry known numeric values listed below; cleanup uses `resources` (orders by id, rider, customers by phone).

## Expected numeric / behavioral values

| Item | Expected |
|---|---|
| Active read cap | `rows.length === 50`; cancelled row excluded; oldest 2 of 52 active rows excluded |
| Cancelled default membership | pending-return COD + online queued/processing/failed included; settled online/COD, deleted, active excluded; pending card has `riders.name/phone` + `returns[id].status='pending'` |
| Cancelled search page | page size 15; `nextPage=2`; page 2 has remaining rows; ordering `created_at DESC, id DESC`; 30-day-old settled row included; deleted row excluded; delimiters `,()` stripped |
| All Orders | delivered + settled cancelled only; unresolved/deleted/15-day-old excluded; default range ends today IST and starts 7 days earlier; page size 15, page 2 remainder, tie-break `id DESC` |
| Fingerprint | two unchanged calls equal; pending-return status change, new unresolved refund, and refund settlement each change it |
| API route | `Cache-Control: no-store`; `view=cancelled` honours `cancelled_q` and ignores `q`; `view=all` honours `q` and ignores `cancelled_q` |
| E2E owner cancel | order leaves Current Orders and enters Cancelled (Case 2 refund-queued or resolved); cancelled API/read reflects it |
| E2E penalized handoff | penalty panel amount = max cap (`cancellation_refund_amount`), controls close after confirm, card becomes read-only Case 2 |
| E2E Rapido | single control books/reopens panel; `Unbook` inline; Drop Page link opens `/drop/<token>` (200, noindex/no-store) |
| E2E All Orders | no `view=all` request before tab click; read-only rows with zero row action buttons; Auto-completed/refund footer signals present |

## Steps

1. Run targeted integration spec:
   `npx vitest run --config vitest.integration.config.ts src/tests/integration/orders/owner-orders-reads.test.ts`
   Record pass/fail per test and fixture UUIDs in Results.
2. Run new E2E spec (dev server on `http://localhost:3000` or Playwright-managed):
   `npx playwright test src/tests/e2e/owner-orders-redesign.spec.ts`
   Record pass/fail and captured fixture UUIDs in Results.
3. Run updated existing owner E2E specs affected by the redesign:
   `npx playwright test src/tests/e2e/cancelled-orders-shell.spec.ts src/tests/e2e/completed-orders-view.spec.ts src/tests/e2e/rider-return-settlement.spec.ts`
4. Capture visual evidence against both reference JPGs (owner dashboard active cards + cancelled Case 1/Case 2 states) using seeded fixture orders; store screenshots under `docs/verification/` or record paths in Results. Compare colors: maroon `#8E1F3D` cancelled band, amber rider status, pink penalty panel, active red/green/blue header bands, light-grey scrollable customer details, rider strip pickup code.
5. Record every step outcome and cleanup verification in Results.

## Pass/fail per step

- Step 1 PASS when all tests in `owner-orders-reads.test.ts` pass; FAIL on any assertion/DB error.
- Step 2 PASS when the Playwright spec passes with no skipped job; FAIL on any timeout/assertion/console error.
- Step 3 PASS when the three existing specs pass after updates; FAIL on any stale-selector or behavior regression.
- Step 4 PASS when screenshots are captured and visually match the reference layout/states; note any intentional spec differences (e.g. new tabs replacing old reference tabs).

## Write risk

- Integration spec inserts ~120 orders (including 52 active + 17 pagination + 17 search + helpers), 2 riders, `order_returns` rows, and updates seeded rows (`friendly_id`, refund/status fields, `deleted_at` on fixtures). All rows are fixture-owned with runtime UUIDs registered in cleanup arrays.
- E2E spec inserts 4–5 orders, may create 1 rider and `order_returns`/pickup rows; owner cancel mutates one fixture order to `cancelled` and may write refund-queue/status fields (no external Razorpay call for COD; if online fixture used, no captured payment id so refund waits in queue). Handoff confirmation mutates fixture return row/penalty fields.
- No existing production/user rows are targeted; no migrations, schema changes, or settings updates. Timestamps for active-cap fixture are future-dated only during the test and deleted before the process exits.

## Cleanup

- Integration `afterEach` batch-deletes every registered order and its child rows (`order_return_otps`, `order_returns`, `order_pickup_otps`, `order_pickup_codes`, `whatsapp_outbox`, `order_items`, then `orders` by `.in('id', ids)`), customers by fixture phone, and riders.
- E2E Playwright fixture teardown deletes `resources.orderIds`, orders by `customerPhones`, customers by phone, and riders after checking no remaining orders reference them. New spec explicitly routes all created ids through `resources`.
- Visual-capture fixture rows were deleted in the capture script's `finally` block (returns/OTPs/pickup codes/items/orders/customers/rider); temporary screenshot scripts live outside the repo in the OS temp directory and all registered row prefixes were re-queried as zero after capture.
- Verify `Results` lists cleanup status; on failure, rerun manual delete for any leftover fixture ids recorded.

## Results

Executed 2026-12-24 against the hosted Supabase project in `.env`/`.env.e2e`.

### Step 1 — Integration reads: PASS (6/6, then 7/7 after review fixes)

`npx vitest run --config vitest.integration.config.ts src/tests/integration/orders/owner-orders-reads.test.ts`

- PASS: active read cap (50 rows, cancelled excluded, oldest 2 excluded, released confirmed readable via `statusFilter: 'confirmed'` + query).
- PASS: default unresolved cancelled membership (pending-return COD + queued/processing/failed online included; settled online/COD, deleted, active excluded; rider info + pending return joined).
- PASS: cancelled search (17 fixture rows; page 1 = 15 / nextPage 2; page 2 = 2; ordering `created_at DESC, id DESC`; friendly_id/phone search; delimiter stripping; 30-day-old settled included; deleted excluded; clear restores unresolved).
- PASS: All Orders (delivered + settled cancelled only; unresolved/deleted/old excluded; default 7-day IST range; explicit old range finds old row; 15 + 2 pagination with id tie-break).
- PASS: snapshot fingerprint stable on unchanged calls; changes on return progress, new queued refund, and refund settlement.
- PASS: `GET /api/admin/orders` view scoping (`view=cancelled` honours `cancelled_q` and ignores `q`; `view=all` honours `q` and ignores `cancelled_q`; both `Cache-Control: no-store`).
- 2026-12-25 review-fix rerun: **7/7 passed (26.67s)**, including the new mixed unresolved-cancelled + delivered All Orders pagination test (3 unresolved online refund rows ahead of 17 delivered rows; page 2 still returns the remaining delivered row). `owner-cancel.test.ts` also passed (5/5) in the combined rerun.
- The test uses a fresh `IT-READ-<suffix>` tag per run; cleanup verified 0 remaining `IT-READ-%` orders after the final run.

### Step 2 — New E2E journey: PASS (1/1, ~24s)

`npx playwright test src/tests/e2e/owner-orders-redesign.spec.ts`

- PASS: owner cancel via inline form; DB confirms `status='cancelled'`, `cancelled_by='owner'`, reason, `refund=250`, `payment_status='requires_refund'`; card leaves Current Orders and appears as Case 2 with `REFUND QUEUED (₹250) • Paid online`.
- PASS: pending-return handoff: `Confirm with penalty` opens panel `100% Penalty — ₹200`, reason + submit confirms; card becomes Case 2 read-only, controls removed, footer `REFUND QUEUED (₹200) • Paid online`; DB return `returned` + penalty 200.
- PASS: single Rapido toggle: `Book Rapido` books, panel opens, `/drop/<token>` link opens popup with heading `Rapido Drop` + customer, response has noindex/no-store headers, DB `rapido_booked_at` set; inline `Unbook` returns to `Book Rapido`, DB null.
- PASS: All Orders not requested before tab click; opening tab preserves `view=all`, triggers fetch, shows delivered + settled cancelled rows with Auto-completed and `NO REFUND DUE (COD)`, zero row action buttons.
- Fixture UUIDs observed in the latest passing run (also cleaned by `resources` teardown): cancel `b8231bd1-3335-4935-a40f-5781ecd6cc8c`, handoff `81fdf6dc-e556-4f0c-b131-55ff8311a62f`, Rapido `650925da-a797-48a5-b6aa-bbcaec876230`; delivered/settled/rider rows were not printed by the spec. Cleanup verified 0 remaining `E2E-ORS-%` orders and riders.
- Dev-only React warning found during this step (`ReturnControl.openPenalty` updating parent state inside a state updater) was fixed and the spec re-run passed.

### Step 3 — Updated existing E2E specs: PASS (5/5 across 3 files)

`npx playwright test src/tests/e2e/cancelled-orders-shell.spec.ts src/tests/e2e/completed-orders-view.spec.ts src/tests/e2e/rider-return-settlement.spec.ts`

- `cancelled-orders-shell.spec.ts`: PASS (tab All Orders, `view=all` URL, `all-orders-section`, deep-link accordion `aria-expanded=true`, no stale Load more assertion).
- `completed-orders-view.spec.ts`: PASS after fixing the URL-order assertion (`?q=...&view=all` ordering accepted via `/[?&]view=all/`); verifies all-orders rows, Auto-completed badge, server-side `?q=`.
- `rider-return-settlement.spec.ts`: PASS (3 tests including return handoff + weekly settlement; owner card located via `cancelled-order-card[data-order-id]`, Case 1 → Case 2 read-only after rider handback, no Food Returns).
- Cleanup verified 0 remaining `E2E-COMP-%` fixture orders.
- 2026-12-25 rerun after all review fixes: **6/6 passed across the four specs in 1.5m** (`owner-orders-redesign.spec.ts`, `cancelled-orders-shell.spec.ts` 2 tests, `completed-orders-view.spec.ts`, `rider-return-settlement.spec.ts` 2 tests). Dev server on port 3000 stopped after the run; fixture cleanup re-query returned `TOTAL_LEFTOVER: 0` across all orders (`E2E-ORS-%`, `E2E-COMP-%`, `E2E Deep Target%`, `E2E Pad %`, `E2E Return %`, `E2E Settle Order %`, `IT-READ-%`, `VIS-%`) and riders.

### Step 4 — Visual evidence vs references: PASS

Captured with temporary seeded fixtures (prefix `VIS-ORS-my1vyu7z7389`; rider `10597a49-c045-4ecf-8afc-474d663243ae`; active orders `e2378d40-fe7d-4994-be62-9d13815b1bd6`, `c5ca3cf9-944a-4bbd-ac77-e104856380f9`, `a59db82e-4426-48e2-ae19-f2c9b09a3482`; cancelled Case 1 `f0d3b551-ea6b-4d31-9aea-3e39c885cf14`; cancelled Case 2 `1ac6a4e0-815c-43f8-b8f1-eef83e993bea`) after seeding pending return + return OTP/pickup codes, then expanded active card customer details and the Case 1 penalty panel:

- `docs/verification/owner-orders-redesign/01-active-dashboard.png` — full dashboard viewport (1920×1080): tabs, Current Orders red/green cards, Dispatched blue card, kept layout/trial banner.
- `docs/verification/owner-orders-redesign/02-active-current-orders.png` — red unassigned header band + red rider strip, green rider-assigned header band + green rider strip, light-grey scrollable customer details with items/total, pickup code only inside rider strip, Rapido control, footer actions.
- `docs/verification/owner-orders-redesign/03-active-dispatched-orders.png` — blue OFD header band, rider strip, elapsed timer, Override/Delivered footer.
- `docs/verification/owner-orders-redesign/04-cancelled-case1-default.png` — maroon `#8E1F3D` header/footer, `RETURN PENDING` pill, expanded Order details + Cancel Source & Reason, amber rider status, Return Code field + green `Confirm food returned`, red `Confirm with penalty`, refund footer.
- `docs/verification/owner-orders-redesign/05-cancelled-case1-penalty-expanded.png` — pink penalty panel with `SELECT PENALTY AMOUNT (Order value: ₹220)`, pre-selected 100% penalty, custom option, required reason, choice-mirroring submit label, Cancel; other accordions collapsed per ticket #199.
- `docs/verification/owner-orders-redesign/06-cancelled-case2-readonly.png` — maroon read-only Case 2 with refund footer and no handoff controls.
- `docs/verification/owner-orders-redesign/07-cancelled-section.png` — combined cancelled section.
- Console errors during capture: none. Intentional differences from reference JPGs: old top tabs replaced by `Orders`/`All Orders`, header bands/strip styling matches palette, Case 1 expanded state collapses accordions per ticket #199 rather than keeping Cancel Source open. Cleanup verified 0 remaining `VIS-%` orders and riders.
- **2026-12-25 recapture after final `.glass-card` CSS restore + review fixes:** new fixtures prefix `VIS-ORS-my2ir65l7064`, rider `d9f25eeb-89ef-435e-8c05-299c07425b9d`, active orders `4672063a-563c-4190-8666-e2ca13907387`, `ab59a19d-cb9a-43c9-ac98-11c3b9d5ec9c`, `a8b1ddba-8b9c-416b-89f1-76c6f760a259`, Case 1 `c10713c0-2d87-4437-bbe1-939c38956bd8`, Case 2 `908e8445-7592-46f9-9ee8-80364e6fbaa5`; all seven PNGs overwritten, `CONSOLE_ERRORS []`, dev server stopped, cleanup re-query verified 0 `VIS-%` orders/riders.

### Step 5 — Cleanup, review fixes & spec gate

- Cleanup re-query after all runs: `E2E-ORS-%` = 0, `E2E-COMP-%` = 0, `E2E Deep Target%` = 0, `E2E Pad %` = 0, `E2E Return %` = 0, `E2E Settle Order %` = 0, `IT-READ-%` = 0, `VIS-%` = 0; `riders` `E2E-ORS-%` = 0, `E2E Return Rider %` = 0, `E2E Settle Rider %` = 0, `VIS-%` = 0 (`TOTAL_LEFTOVER: 0`, read-only query 2026-12-25).
- **Independent review findings (2026-12-25) — all 7 fixed with regression coverage:**
  1. Active poll is now authoritative (no `since` merge), so orders leaving the active set disappear on the next tick even with unchanged cancelled fingerprint; regression in `OwnerDashboardRedesign.test.tsx`, legacy merge test updated in `OwnerDashboardMerge.test.tsx`.
  2. All Orders pagination scans filtered settled membership from raw offset 0 and slices matched rows; regression in `completedOrdersRead.test.ts` + hosted-DB mixed unresolved/delivered integration test (7/7 pass).
  3. Owner cancel reconciles post-update payment capture/refund state, sets `cancellation_refund_amount`/`requires_refund`, and executes the refund; regressions for late paid and already-`requires_refund` capture races in `ownerOrderCancelActions.test.ts`.
  4. `ReturnOtpPanel` retries after 2s when the server returns an already-expired `expiresAt`; regression in `ReturnOtpPanel.test.tsx`.
  5. Snapshot uses narrow `readCancelledFingerprintState()` (no full cancelled-history/returns scan) and the client sends `includePendingReturns: false`; snapshot/URL tests and new `cancelledOrdersRead` fingerprint tests updated.
  6. In-flight cancelled + All Orders load-more requests are aborted and key-checked on search/range changes; regressions in both load-more race tests in `OwnerDashboardRedesign.test.tsx`.
  7. Custom penalty requires a non-empty integer in `[1, cap]` with inline error instead of silently submitting ₹1; regression in `ReturnControl.test.tsx`.
- **Spec gate (2026-12-25):** `lint`, `typecheck`, and `verify:static` (19 gates) passed; full unit suite passed **438 files / 4,189 tests**; `next build` passed (Next.js 16.4.6, compiled + TypeScript + static pages OK). The combined `npm run verify:spec` run was interrupted during its unit stage by the background-process low-memory reaper, so after lint/typecheck/static had passed the full `npm run test` and `npm run build` steps were completed separately and passed.
- All changes remain **uncommitted** on `feat/185-owner-orders-redesign` (no commit, push, PR, or issue writes).

### 2026-12-25 — Owner Orders UI reference alignment (uncommitted, loop plan `2026-12-25-owner-orders-ui-reference-alignment.md`)

- **Visual (PASS):** fresh captures `docs/verification/owner-orders-redesign/01-active-dashboard.png` … `07-cancelled-section.png` with fixture prefix `VIS-ORS-my2n3qw31776`; compared against `owner-orders-dashboard.jpg` + `owner-cancelled-cards.jpg`. One 3-col active grid under plain `Current Orders` with red/green/blue bands, `BILL: ₹… (Paid)` online-paid only, `Prep:`/`Dispatched:` timers, white panels, full-width rider bars with eye+`View`, yellow/black Rapido beside single-line pickup code in equal-height row, blue OFD `Rider Status`, quiet `Unable to fulfil` + outlined print (absent in browser captures per `canPrint()`) + orange primary + disabled Delivered; cancelled Case 1 both accordions default open with maroon header/footer (no customer/Placed header line) + amber `Rider Status` + `Return Code` (no countdown) + green `Confirm food returned` + full-width red `Confirm with penalty`; penalty click collapses other accordions and shows rose panel with `(Order value: ₹…)`, `₹` prefix custom input, full-width confirm, centered Cancel; Case 2 both accordions open read-only. Approved overrides hold (rider-bar labels, yellow Rapido, no View Rider Payouts link, pill tabs/no alert, OFD footer behavior with no pickup code, `Paid online` wording). `CONSOLE_ERRORS []`, cleanup `TOTAL_LEFTOVER: 0` (all prefixes 0).
- **Unit / static (PASS):** targeted checks during alignment: Step 5 **7 files / 67 tests**, Step 6 **4 files / 38 tests**; final full `npm run test` **438 files / 4,195 tests passed** (269.76 s); `npm run typecheck`, `npm run lint`, `npm run verify:static` (all 19 gates) pass. Regression tests updated for merged grid/heading (`OrdersPageShell`, `OwnerDashboardRedesign`, `PendingReturns`, both `OwnerDashboardClient` tests, `AdminLayout` Store label), banner gating (`OwnerDashboardSnapshot`), rider earning moved into expanded panel (`order-card-earning-chip`), Rapido labels, PickupCodePanel, ReturnOtpPanel (countdown removed; rotation/skew retry kept), CancelledOrderCard defaults/header, ReturnControl penalty layout, and `bug-051-061-062-regression` (no bare locale date call).
- **E2E (PASS — 16/16 across 10 spec files):** updated `cancelled-orders-shell.spec.ts` (merged `Current Orders` heading/`#current-orders-section`, no `Dispatched Orders` heading/`#dispatched-orders-section`), `owner-orders-redesign.spec.ts` (`Rapido` / `Booked`), `owner-panels-and-clean-dispatch.spec.ts` (expand collapsed `Assigned` rider bar to assert rider name + phone), `cod-delivery-journey.spec.ts` / `online-payment.spec.ts` / `rider-trip-payout.spec.ts` (`Food Is Ready`), and pickup-code extraction in `cod-delivery-journey` + `rider-trip-payout` (`span.tabular-nums`). Serial runs against dev `:3000`: batch 1 (`cancelled-orders-shell`, `owner-dispatch-queue-latency`, `owner-orders-redesign`, `owner-panels-and-clean-dispatch`, `owner-release-dispatch`) **8 passed (1.6m)**; batch 2 (`batch-dispatch`, `cod-delivery-journey`, `online-payment`, `rider-return-settlement`, `rider-trip-payout`) **8 passed (4.3m)**. `check-cleanup.mjs`: `TOTAL_LEFTOVER: 0`.
- **Build / close-out (PASS):** `npm run build` passed (`BUILD_ID` `2N7L6P1CSRFQ9_kc3M2Uf`); `npm run typecheck`, `npm run lint`, `npm run verify:static` pass; dev server stopped; all changes remain uncommitted on `feat/185-owner-orders-redesign` (no commit/push/PR/issue writes). Includes the pre-existing uncommitted "Manual dispatch" → "Dispatch" wording changes.

### 2026-12-25 — Owner orders UI review follow-up (uncommitted)

- **Visual:** recaptured `01`–`07` with prefix `VIS-ORS-my2pb9g16544`, `CONSOLE_ERRORS []`; headers now `#ORD-1165`/`#ORD-1164`/`#ORD-1162`/`#ORD-1163`/`#ORD-1158` (capture fixture changed from `VIS-`; production uses `order_prefix` default `ORD`). OFD card hides the Rapido control (header Rapido chip retained when booked); footer `Unable to fulfil` is an outlined black-text button; cancelled footer payment status is boxed in the same `#F6D9DE`/`#8E1F3D` pill as the header. Cleanup `TOTAL_LEFTOVER: 0`.
- **Unit/static (PASS):** targeted **8 files / 89 tests**; `npm run typecheck`, `npm run lint`, `npm run verify:static` (all gates), `npm run build` pass.
- **E2E (PASS — affected specs):** `cancelled-orders-shell` (2), `owner-orders-redesign` (1), `owner-panels-and-clean-dispatch` (1), `owner-release-dispatch` (3) — **7/7 passed in 48.2s**; dev server stopped; cleanup 0. Full 16-test batch not rerun.

### 2026-12-25 — Owner orders UI review follow-up 2 (uncommitted)

- **Applied:** cancelled footer switched to short boxed `[REFUND] : [QUEUED]` / `[REFUND] : [SUCCEEDED]` etc. tokens with amount + `Paid online` plain outside (legacy `formatRefundFooter` retained for All Orders); card-level `Confirm with penalty` now yellow `#FFD400` with black text while final penalty-panel submit stays red; Assigned rider bar shows `Assigned: <rider name>` after lookup (fallback `Assigned`, still expandable); card border token `#D2D7DE` → `#000000`, panel border `#D8DDE4` → `#1F2937`. Rapido button intentionally unchanged.
- **Unit/static/build (PASS):** targeted **7 files / 56 tests**; `npm run typecheck`, `npm run lint`, `npm run verify:static` (all gates), `npm run build` pass.
- **E2E (PASS — affected specs):** `owner-orders-redesign.spec.ts` + `owner-panels-and-clean-dispatch.spec.ts` — **2/2 passed in 32.6s** (updated footer token expectations and exact rider-name locator); dev server stopped.
