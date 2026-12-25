- Yellow Rapido (preparing/ready, no rider) opens the panel only — it no longer sets rapido_booked_at.
- Expanded panel = QR + one-word declare button Booked beside it + helper line. Removed: Get Address link, + Paste Rapido tracking link… toggle/input/WhatsApp send (buildTrackingWaUrl), and the pre-booking Dispatched button.
- Tap Booked → rapido_booked_at set → card turns green (PREPARING · RAPIDO / READY · RAPIDO), rider strip becomes green Rapido booked (View note: no in-app rider — handled via Rapido). Control becomes plain yellow Booked (toggles panel); Unbook moves inside the panel as a small secondary action; Undo toast stays.
- Panel after booking: QR stays, declare button flips to non-clickable ✓ Booked, green Dispatched appears — disabled "Mark Food Is Ready first" while preparing, enabled on ready. Footer Dispatch hidden while Rapido-booked.
- Unbook (panel) until Dispatched only: reverses to red, returns the order to the rider pool; blocked after OFD as today.
- Dispatched (ready only) → dispatchOrder → blue OFD card, Rapido chip, Rapido • Out for Delivery, Delivered button as today.
- Drop page unchanged; QR TTL 10 → 30 min.

Customer tracker (Rapido OFD)
- No map layer at all (no Show Live Map, LiveRiderMap, floating map cancel), no ETA/timer, stepper removed.
- Map's background slot becomes a simple decorative rider-on-road animation (inline SVG/CSS/framer-motion, aria-hidden, pointer-events-none, static under reduced motion, no text claims).
- Sheet card: Delivery Partner / Arriving via Rapido / Your order is coming by Rapido. / Check your SMS from Rapido for the tracking link and delivery OTP. Share the OTP only after you receive the parcel.
- Inline cancel block stays (fix its "being prepared" wording for Rapido OFD); delivered screen unchanged when the order flips to delivered (owner tap or 2h sweep).

Explicitly out: rapido_tracking_url, any DB migration, drop-page textbox, in-app customer tracking link, WhatsApp helper.

GLOSSARY.md already carries the resolved terms (Rapido booking, Rapido drop page, Rapido dispatch).

No code written yet. Say the word and I'll implement it — or I can write this up as a plan file under docs/plans/ first if you want it parked in the repo.
