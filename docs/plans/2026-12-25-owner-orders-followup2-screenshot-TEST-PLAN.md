# Owner orders UI follow-up 2 — screenshot recapture TEST PLAN (2026-12-25)

Visual-only recapture requested by the owner after applying the follow-up 2 UI decisions; no
product code changes.

## Canonical source

- `src/components/owner/CancelledOrderCard.tsx` — boxed `REFUND` / `NO REFUND` + state tokens;
  amount and `Paid online` plain outside the pills.
- `src/components/owner/ReturnControl.tsx` — card-level `Confirm with penalty` is yellow
  (`bg-order-rapido-yellow`, black text); final penalty-panel submit stays red `#D9303E`.
- `src/components/owner/RiderPanel.tsx` — Assigned bar shows `Assigned: <rider name>` once
  `/api/admin/riders/[riderId]` resolves (fallback `Assigned`).
- `src/app/globals.css` — `--color-order-card-border: #000000`,
  `--color-order-panel-border: #1F2937`.
- Capture script (outside repo): `C:/Users/iamku/AppData/Local/Temp/owner185-visual/visual-verify.mjs`
  → `docs/verification/owner-orders-redesign/01`–`07`.
- Fixture reset/seed/cleanup: `visual-verify.mjs` `finally` block;
  `C:/Users/iamku/AppData/Local/Temp/owner185-visual/check-cleanup.mjs` re-queries `VIS-%`.

## Fixture (exact values)

- Run prefix: `VIS-ORS-<suffix>` (unique per run; name prefix for cleanup).
- Rider: `Amit Kumar`, generated phone `91XXXXXXXXXX`, active + online.
- `ORD-1165` — `Aarav Sharma`; preparing, unassigned, online paid; `total_amount` ₹482;
  `delivery_fee` ₹2; pickup code `2946`; prep deadline ~10:33.
- `ORD-1164` — `Priya Verma`; ready, assigned `Amit Kumar`; `total_amount` ₹320;
  `delivery_fee` ₹0; `rider_earning` ₹32; pickup code `1842`; prep deadline ~04:15.
- `ORD-1162` — `Rohan Mehta`; out_for_delivery, assigned; `total_amount` ₹450;
  `rider_earning` ₹45; dispatched ~08m ago; no pickup code.
- `ORD-1163` — `Rahul Sharma`; cancelled Case 1; `total_amount` ₹220;
  `cancellation_refund_amount` ₹220; online `requires_refund`; pending return; return OTP `4921`.
- `ORD-1158` — `Neha Gupta`; cancelled Case 2 (read-only); `total_amount` ₹310;
  `cancellation_refund_amount` ₹310; `refunded_amount` ₹310; online `refunded`.
- Order UUIDs are generated per run, logged as JSON by the script, and tracked for deletion
  (all 5 order rows + pickup/return/OTP children + 1 rider + customer phones).

## Steps / pass-fail

1. Write this plan; start dev server from the worktree (`start-dev.mjs`) and confirm
   `http://localhost:3000` is reachable — pass/fail.
2. Run `node C:/Users/iamku/AppData/Local/Temp/owner185-visual/visual-verify.mjs`; seed succeeds and
   JSON logs 5 order IDs — pass/fail.
3. `/admin/orders?q=<prefix>&cancelled_q=<prefix>` loads with `Owner Dashboard`, 3 active cards,
   2 cancelled cards, pickup codes `2946` + `1842`, return OTP `4921`, and `CONSOLE_ERRORS []` —
   pass/fail.
4. Fresh `01`–`07` PNGs written to `docs/verification/owner-orders-redesign/`; inspect:
   - `02-active-current-orders.png`: black card borders, `Assigned: Amit Kumar` on the green card,
     no `Unable to fulfil` regression.
   - `04-cancelled-case1-default.png`: footer reads `PAYMENT STATUS: [REFUND] : [QUEUED] (₹220) • Paid online`
     with two pale-pink/maroon pills and plain amount/method; `Confirm with penalty` has yellow
     fill (`rgb(255, 212, 0)`) and black text; card/panel borders black/near-black.
   - `05-cancelled-case1-penalty-expanded.png`: final confirm submit is red `#D9303E` (not yellow)
     and Cancel stays centered.
   - `06-cancelled-case2-readonly.png`: footer reads `[REFUND] : [SUCCEEDED] (₹310) • Paid online`.
   - `01-active-dashboard.png` + `07-cancelled-section.png`: full-page composition intact —
     pass/fail per item.
5. Copy fresh PNGs to temp preview `preview/shots/`, build a combined follow-up summary screenshot
   (or update preview captions), open the result for the owner — pass/fail.
6. Cleanup verified: `node .../check-cleanup.mjs` reports `TOTAL_LEFTOVER: 0`; dev server stopped;
   no product code changed — pass/fail.

## Write risk

Shared hosted Supabase: 5 `orders`, 1 `riders`, 1 `order_pickup_codes` ×2, 1 `order_returns`,
1 `order_return_otps`, a generated rider phone and customer phone rows. Browser actions are
read-only except opening/closing the client-side penalty panel (not submitted), so no order
status/payment mutation. Low risk; every seeded row is deleted in the script `finally` block.

## Cleanup

`visual-verify.mjs` `finally` deletes `order_return_otps` → `order_returns` → `order_pickup_codes`
→ `order_items` → `orders` (by tracked IDs and seeded phones), `customers` by seeded phones, then
the rider (when unreferenced). Re-run `check-cleanup.mjs` and require `TOTAL_LEFTOVER: 0`; stop
the dev server. Temp preview files live outside the repo.

## Results (2026-12-25) — PASS

- Dev server responded `200` at `http://localhost:3000`; capture script completed and logged
  prefix `VIS-ORS-my2s355g9225`, rider `25236844-d2f7-45b2-9891-4b85c1f32257`, active orders
  `fae42e36-e90c-4089-9976-e9ba908fbc96` / `dd2976e3-f5c7-416e-b63b-6680d6d46bc4` /
  `3a0713c2-09bc-4823-b50b-6673b8fd4e51`, Case 1 `ed462554-ca1c-4092-8b72-d01b24599508`,
  Case 2 `331cab75-6611-41f5-937a-629f4e9753bb`; `CONSOLE_ERRORS []`.
- Fresh `01`–`07` PNGs written to `docs/verification/owner-orders-redesign/`:
  - `02`: three active cards separated by black borders; green card shows `Assigned: Amit Kumar`
    with `View`; pickup codes `2946`/`1842`; yellow Rapido; no OFD Rapido.
  - `04`: `Confirm with penalty` is yellow with black text; footer reads
    `PAYMENT STATUS: [REFUND] : [QUEUED] (₹220) • Paid online` with two pale-pink/maroon pills
    and plain amount/method.
  - `05`: penalty panel open; final submit is red `Confirm with 100% Penalty (₹220)`; Cancel
    centered; footer tokens unchanged.
  - `06`: read-only Case 2 footer reads `[REFUND] : [SUCCEEDED] (₹310) • Paid online`.
  - `01`/`07`: full dashboard and cancelled section composition intact.
- Preview `C:/Users/iamku/AppData/Local/Temp/owner185-visual/preview/index.html` updated with fresh
  shots and follow-up 2 captions; `preview-check.mjs` returned `errors: []`,
  `desktopOverflow: 0`, `mobileOverflow: 0`, lightbox open/close true. Preview + key PNGs opened
  for the owner.
- `check-cleanup.mjs`: `TOTAL_LEFTOVER: 0`; port 3000 has no listener after stopping the dev
  server; no product source changed.
