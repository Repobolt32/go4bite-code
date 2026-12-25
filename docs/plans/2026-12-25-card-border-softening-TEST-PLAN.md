# Card border softening — visual proof TEST PLAN (2026-12-25)

Visual-only proof that active and cancelled card outer borders are 1px black after reducing
`border-2` → `border`; no product code changes in this capture step.

## Canonical source

- `src/components/owner/OrderCard.tsx` — root `border border-order-card-border`.
- `src/components/owner/CancelledOrderCard.tsx` — root `border` with `border-order-card-border`.
- `src/app/globals.css` — `--color-order-card-border: #000000` unchanged; panel token unchanged.
- Temp capture script: `C:/Users/iamku/AppData/Local/Temp/owner185-visual/visual-verify.mjs`
  → `docs/verification/owner-orders-redesign/01`–`08` + computed border logs.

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
3. Active card computed style: `borderTopWidth: 1px`, `borderTopStyle: solid`,
   `borderTopColor: rgb(0, 0, 0)` — pass/fail.
4. Cancelled card computed style: `borderTopWidth: 1px`, `borderTopStyle: solid`,
   `borderTopColor: rgb(0, 0, 0)` — pass/fail.
5. Refresh `01` and `08` screenshots; no console errors — pass/fail.
6. `check-cleanup.mjs` reports `TOTAL_LEFTOVER: 0`; dev server stopped; no product code changed —
   pass/fail.

## Write risk

Shared hosted Supabase: same as Cancelled-tab recapture (5 orders, 1 rider, 2 pickup codes,
1 pending return + OTP, generated phones). UI interactions are client-side tab switches and
opening/closing the penalty panel without submitting. Low risk; script `finally` deletes all
seeded rows.

## Cleanup

Script `finally`: `order_return_otps` → `order_returns` → `order_pickup_codes` → `order_items` →
`orders` (tracked ids + seeded phones) → `customers` by phone → unreferenced rider. Re-run
`check-cleanup.mjs` and require `TOTAL_LEFTOVER: 0`; stop dev server.

## Results (2026-12-25) — PASS

- Prefix `VIS-ORS-my2u2y0q1250`; rider `0eb827fe-a505-4532-a58d-711ce8a020fb`; active
  `73b0d3aa-641b-437d-a59d-deb306e07e17` / `b83ec581-2d06-46a8-83c2-f766a6ce9d8e` /
  `b413402e-d0ef-46ab-b10c-4346c72c8271`; Case 1 `28b34650-3621-41be-bb39-755b3dfd0af3`;
  Case 2 `16489c1d-d05d-40af-a0a6-c8f8f23c3541`.
- Computed style on rendered active card: `{"width":"1px","style":"solid","color":"rgb(0, 0, 0)"}`.
- Computed style on rendered cancelled card: `{"width":"1px","style":"solid","color":"rgb(0, 0, 0)"}`.
- `CONSOLE_ERRORS []`; `01`–`08` refreshed at 15:44; `check-cleanup.mjs` →
  `TOTAL_LEFTOVER: 0`; dev server stopped; no product code changed in this capture step.
