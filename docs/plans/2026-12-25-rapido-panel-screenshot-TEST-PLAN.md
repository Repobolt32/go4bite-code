# Rapido expanded-panel screenshot — TEST PLAN (2026-12-25)

Analysis-only capture requested by the owner; no product code changes.

## Canonical source

- `src/components/owner/RapidoDispatch.tsx` — `Rapido` button → `bookForRapido` → `RapidoPanel`
  (mints signed drop URL and QR through `createRapidoDropUrl`).
- `src/app/actions/rapidoDropActions.ts` / `src/lib/rapidoDropToken.ts` — signed token, TTL 600 s,
  `POST`-free local URL `${NEXT_PUBLIC_RESTO_APP_URL}/drop/<token>`; no external Rapido API call.
- `src/app/drop/[token]/page.tsx` + `src/components/RapidoDropActions.tsx` — drop page opened by
  `Get Address` / QR, showing receiver name, phone, address, lat/lng with Copy buttons.

## Fixture (exact IDs/values)

- Order id: `60d21f2f-25bf-4d97-a22f-1bfb4bf95aa5`
- `friendly_id`: `ORD-1199`
- `customer_name`: `Rahul Sharma`; `customer_phone`: `9862833348`
- `delivery_address`: `42 Residency Road, Bengaluru 560025`
- `lat`: `12.9716`; `lng`: `77.5946`; `distance_km`: `3`
- `order_status`: `preparing`; `rider_id`: null; `rapido_booked_at`: null
- `payment_method`: `online`; `payment_status`: `paid`
- Items: `2x Paneer Tikka` @ `₹140` = `₹280`; `1x Garlic Naan` @ `₹60`; `1x Dal Makhani` @ `₹80`
  → item sum `₹420`; `delivery_fee`: `₹30`; `total_amount`: `₹450`
- Pickup code rows: `order_pickup_codes` for the order with code `2946` (hash + sealed enc only).
- Prefix for cleanup searches: `VIS-RAP-shot-20261225`.

## Steps / pass-fail

1. Start dev server with project capture env (`start-dev.mjs`), `GET /` responds 200 — pass/fail.
2. Seed the order + pickup code rows; row exists with exact id — pass/fail.
3. Open `/admin/orders?q=ORD-1199` with admin session; card shows `#ORD-1199`, `PREPARING`,
   Pickup Code `2946`, yellow `Rapido` button, no `Assigned` rider bar — pass/fail.
4. Click `Rapido` on the card. Expect server action sets `rapido_booked_at` non-null; control shows
   `Booked` + `Unbook`; `rapido-panel` visible; `rapido-drop-qr` visible with a non-empty PNG data
   URL; `rapido-get-address` href starts `http://localhost:3000/drop/`; paste-tracking tool visible.
   Screenshot card to `C:/Users/iamku/AppData/Local/Temp/owner185-visual/rapido-panel.png`.
5. Open the `rapido-get-address` href in a new tab. Expect heading `Rapido Drop` with Receiver name
   `Rahul Sharma`, Phone `9862833348`, Address `42 Residency Road, Bengaluru 560025`, Location
   `12.9716, 77.5946`, Copy buttons and orange `Rapido` button. Screenshot to
   `C:/Users/iamku/AppData/Local/Temp/owner185-visual/rapido-drop-page.png`.
6. DB check: order `rapido_booked_at` non-null; no other rows created (drop page is read-only).

## Write risk

Shared hosted Supabase DB: one `orders` insert, one `order_pickup_codes` insert, one
`orders.rapido_booked_at` update by the existing `bookForRapido` action. No external Rapido API
request or charge (drop URL/token are local signed JWT). Low risk; removable by deleting these rows.

## Cleanup

Delete `order_pickup_codes` and `orders` for order id `60d21f2f-25bf-4d97-a22f-1bfb4bf95aa5`, verify
both counts 0; stop dev server. No repo source changes.
