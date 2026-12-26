# Card border continuity — visual proof TEST PLAN (2026-12-25)

Visual proof that every side of active and cancelled card outer borders renders continuously
after restoring `border-2` with a softer dark-slate token (`#4B5563`); no product code changes
in this capture step.

## Canonical source

- `src/app/globals.css` — `--color-order-card-border: #4B5563`; panel token unchanged.
- `src/components/owner/OrderCard.tsx` — root `border-2 border-order-card-border`.
- `src/components/owner/CancelledOrderCard.tsx` — root `border-2` with `border-order-card-border`.
- Temp capture script: `C:/Users/iamku/AppData/Local/Temp/owner185-visual/visual-verify.mjs`
  → `docs/verification/owner-orders-redesign/01`–`08` + per-side computed border logs.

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
3. Active card computed style on all four sides: `2px solid rgb(75, 85, 99)` — pass/fail.
4. Cancelled card computed style on all four sides: `2px solid rgb(75, 85, 99)` — pass/fail.
5. Refresh `01`–`08`; inspect screenshot pixels on all four sides; no console errors — pass/fail.
6. `check-cleanup.mjs` reports `TOTAL_LEFTOVER: 0`; dev server stopped; no product code changed —
   pass/fail.

## Write risk

Shared hosted Supabase: same as prior visual recaptures (5 orders, 1 rider, 2 pickup codes,
1 pending return + OTP, generated phones). UI interactions are client-side tab switches and
opening/closing the penalty panel without submitting. Low risk; script `finally` deletes all
seeded rows.

## Cleanup

Script `finally`: `order_return_otps` → `order_returns` → `order_pickup_codes` → `order_items` →
`orders` (tracked ids + seeded phones) → `customers` by phone → unreferenced rider. Re-run
`check-cleanup.mjs` and require `TOTAL_LEFTOVER: 0`; stop dev server.

## Results (2026-12-25) — PASS

- Prefix `VIS-ORS-my2vc3518515`; rider `299387b0-e2f9-4eec-afb7-b98ab6b7fd16`; active
  `840f1845-e4c9-4462-84cc-772571475d4f` / `4702154d-edee-4a98-a6c6-719f2a2d7b55` /
  `bf2b8de5-5058-4765-a932-1e28dd5fa993`; Case 1 `c8ea33e2-b23f-42dd-93d6-825386b3a7b8`;
  Case 2 `a3da9af3-b935-4891-a603-be54e18c2376`; `CONSOLE_ERRORS []`.
- Rendered active card computed border:
  `top/right/bottom/left = 2px solid rgb(75, 85, 99)`.
- Rendered cancelled card computed border:
  `top/right/bottom/left = 2px solid rgb(75, 85, 99)`.
- Screenshot pixel scan (exact `#4B5563` runs): `02` shows continuous vertical edges at
  x=0/1, 385/386, 407/408, 791/792, 813/814, 1198/1199 and horizontal edges at y=40/41 and
  bottom; `08` shows continuous vertical edges at x=504/505, 1094/1095 (Case 1) and
  1112/1113, 1702/1703 (Case 2) plus horizontal top/bottom runs — all four outer sides of
  every card present.
- `01`–`08` refreshed; `check-cleanup.mjs` → `TOTAL_LEFTOVER: 0`; dev server stopped.
