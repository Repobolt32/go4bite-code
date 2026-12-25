# Rapido Visual Showcase Test Plan (2026-12-25)

- **Canonical source:** `docs/plans/2026-12-25-rapido-booked-flow-and-tracker.md`
- **Fixture:** Single `VIS-RPD-<suffix>` order (`total_amount: 390`, `delivery_fee: 30`, `payment_method: 'online'`, `payment_status: 'paid'`, `order_status: 'preparing'`).
- **Expected numeric values:** Bill `₹390 (Paid)`; customer cancel preview refund `₹360` (`₹30` delivery fee retained); delivered total `Rs 390`.
- **Steps (pass/fail):**
  1. **PASS** — Owner pre-book red card with Rapido QR panel open -> `01-owner-red-prebook-panel.png`
  2. **PASS** — Owner booked preparing green card (`PREPARING · RAPIDO`) -> `02-owner-booked-preparing.png`
  3. **PASS** — Owner booked ready green card (`READY · RAPIDO`) -> `03-owner-booked-ready.png`
  4. **PASS** — Owner blue OFD card (`OUT FOR DELIVERY`, `Rapido • Out for Delivery`) -> `04-owner-blue-ofd.png`
  5. **PASS** — Customer mobile 390×844 peek (`RapidoRoadScene` + Rapido card) -> `05-customer-mobile-peek.png`
  6. **PASS** — Customer mobile 390×844 expanded (partner card, cancel box, Call Restaurant, summary) -> `06-customer-mobile-expanded.png`
  7. **PASS** — Customer mobile 390×844 delivered -> `07-customer-mobile-delivered.png`
- **Write risk:** Temporary test order + customer row in hosted Supabase; isolated by unique `VIS-RPD-<suffix>` prefix.
- **Cleanup:** Deleted `order_pickup_codes`, `order_items`, `orders`, and `customers` rows; verified `LEFTOVER_VIS_RPD: 0`.
