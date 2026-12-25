# Cancelled tab — visual recapture TEST PLAN (2026-12-25)

Visual-only recapture after moving Cancelled out of the Orders board onto its own tab; no
product code changes in this capture step.

## Canonical source

- `src/components/owner/OwnerDashboardClient.tsx` — pill tab switcher `Orders | Cancelled |
  All Orders`; each tab renders only its own view (`#current-orders-section`,
  `#cancelled-orders-section`, `all-orders-section`); `?view=cancelled` selects the Cancelled tab;
  `/admin/cancelled-orders` still redirects there.
- Temp capture script: `C:/Users/iamku/AppData/Local/Temp/owner185-visual/visual-verify.mjs`
  → `docs/verification/owner-orders-redesign/01`–`08`.

## Fixture (exact values)

- Run prefix: `VIS-ORS-<suffix>` (unique per run; cleanup tag on customer names).
- Rider: `Amit Kumar`, generated phone `91XXXXXXXXXX`, active + online.
- `ORD-1165` `Aarav Sharma` — preparing, unassigned, online paid; total ₹482; delivery fee ₹2;
  pickup code `2946`.
- `ORD-1164` `Priya Verma` — ready, assigned Amit Kumar; total ₹320; rider earning ₹32;
  pickup code `1842`.
- `ORD-1162` `Rohan Mehta` — out_for_delivery, assigned; total ₹450; rider earning ₹45.
- `ORD-1163` `Rahul Sharma` — cancelled Case 1; total ₹220; refund queued ₹220; return OTP `4921`.
- `ORD-1158` `Neha Gupta` — cancelled Case 2 read-only; total ₹310; refunded/succeeded ₹310.
- Order UUIDs are generated per run, logged as JSON, and removed by the script `finally`.

## Steps / pass-fail

1. Start dev server from worktree (`start-dev.mjs`), `GET http://localhost:3000` returns 200 —
   pass/fail.
2. Run `node .../visual-verify.mjs`; seed logs 5 order IDs — pass/fail.
3. Orders tab (`/admin/orders?q=<prefix>&cancelled_q=<prefix>`): tabs read
   `Orders | Cancelled | All Orders`; `Orders` is selected; `08`/`01` show only Current Orders
   (no Cancelled section below); 3 active cards, pickup codes `2946`/`1842`, `Assigned: Amit Kumar`,
   no console errors — pass/fail.
4. Click the `Cancelled` tab: URL contains `view=cancelled`; `Cancelled` tab selected;
   `#current-orders-section` absent; 2 cancelled cards, return OTP `4921`, yellow
   `Confirm with penalty`, tokens `REFUND : QUEUED (₹220)` / `REFUND : SUCCEEDED (₹310)` —
   pass/fail.
5. `08-cancelled-tab.png` + refreshed `01`–`07` written; screenshot check passes — pass/fail.
6. `check-cleanup.mjs` reports `TOTAL_LEFTOVER: 0`; dev server stopped; no product code changed —
   pass/fail.

## Write risk

Shared hosted Supabase: same as follow-up 2 recapture (5 orders, 1 rider, 2 pickup codes,
1 pending return + OTP, generated phones). UI interactions are client-side tab switches and
opening/closing the penalty panel without submitting. Low risk; script `finally` deletes all
seeded rows.

## Cleanup

Script `finally`: `order_return_otps` → `order_returns` → `order_pickup_codes` → `order_items` →
`orders` (tracked ids + seeded phones) → `customers` by phone → unreferenced rider. Re-run
`check-cleanup.mjs` and require `TOTAL_LEFTOVER: 0`; stop dev server. Temp preview outside repo.

## Results (2026-12-25) — PASS

- Dev server returned `200`; capture logged prefix `VIS-ORS-my2sjxyu4725`, rider
  `8701a2db-f925-4b24-b0a2-a0da04b0dace`, active orders
  `98975f6e-bb60-4419-91ea-4c80b4b41030` / `5bece2cd-cea2-495a-995e-b19e889bcf8c` /
  `8c62c1ce-cb64-4a41-92b6-58a601b69621`, Case 1 `48e1e688-36c2-4e1b-825b-082f0d53447a`,
  Case 2 `9834c8e7-27f5-4976-b635-8fe3831e0989`; `CONSOLE_ERRORS []`.
- `01-active-dashboard.png`: pill tabs `Orders | Cancelled | All Orders`, Orders active; only
  the three-column Current Orders grid (no Cancelled heading/cards below).
- `08-cancelled-tab.png`: Cancelled tab active; only cancelled handoff cards + own search; no
  Current Orders section; footer tokens `REFUND : QUEUED (₹220)` and `REFUND : SUCCEEDED (₹310)`.
- `02`–`07` refreshed from the same run; `04` shows yellow `Confirm with penalty`, `05` keeps red
  final submit; `07` shows the cancelled section under its heading/search.
- Preview updated with `08-cancelled-tab.png` and tab-aware captions;
  `preview-check.mjs` → `errors: []`, `desktopOverflow: 0`, `mobileOverflow: 0`, lightbox open/close
  true.
- `check-cleanup.mjs`: `TOTAL_LEFTOVER: 0`; dev server stopped; no product source changed in this
  capture step.
