# Manual QA — Actor & Path Checklist

**Date:** 2026-12-13
**Scope:** daily customer / owner / rider workflows, money paths, cancellation, batching, returns.
**Mode:** local dev against the configured Supabase project (no Docker, no local DB).
**Evidence rule:** a step passes only when both the UI result and the DB row agree. Record the order UUID (or `friendly_id`) and the observed DB values next to each failure.

---

## 0. How to use

- `[ ]` = not run, `[x]` = pass, `[!]` = fail (write the defect below the line).
- **P0** = money / order state / auth. **P1** = core daily flow. **P2** = edge or cosmetic.
- Run one scenario at a time, and run the DB snapshot in §7 after every state transition.
- Do not mark a P0 pass from a toast or a green button. Check the row.

---

## 1. Preconditions

### 1.1 Actors and devices

| Actor | Entry point | Isolation requirement |
|---|---|---|
| Customer | `/` → `/checkout` → `/track/order/<uuid>` | Stay in **one browser profile** for the whole run; tracking is cookie-scoped |
| Owner | `/admin/login` → `/admin/orders` | Separate profile |
| Rider | `/rider/login` → `/rider/dashboard` | Phone or separate profile; needs geolocation + online toggle |
| DB | Supabase SQL editor | Read-only except tagged test rows |

- [ ] **ENV-01 (P0)** Customer, owner, and rider sessions do not share cookies.
- [ ] **ENV-02 (P0)** Rider device has a location fix inside the delivery radius and can be moved to the customer pin.
- [ ] **ENV-03 (P1)** `GET /api/health` returns OK.
- [ ] **ENV-04 (P1)** Razorpay key is test mode (`rzp_test_…`) if online payments will be tested.
- [ ] **ENV-05 (P1)** Record DB-vs-PC clock skew: `select now();` vs PC time. The 30-second free-cancel window is anchored on DB timestamps; a skew shifts every boundary.

### 1.2 Settings snapshot and test values

Snapshot before mutating, restore in §8.

| Setting | Snapshot | Set for test | Why |
|---|---|---|---|
| `restaurant_settings.cancellation_fee` | | `20` | Default is 0, which makes stages 1/2/3 indistinguishable |
| `restaurant_settings.auto_reject_minutes` | | `10` (floor) | Default 30 is too slow to watch; restore after |
| `restaurant_settings.min_order_amount` | | `0` or known value | Validate the gate deliberately |
| `app_settings.delivery_enabled` | | `true` | Restaurant online |
| `app_settings.max_delivery_radius` | | known km | Out-of-zone test |
| `restaurant_profile.tax_enabled` / `gst_rate` | | on, `5` | Pricing and refund math |
| `NEXT_PUBLIC_ENABLE_COD` | | `true` | COD button visible |
| Active offers | | one `discount_percent`, one `free_delivery` | Offer behavior |

### 1.3 Fixtures — fill in before testing

| Item | Value |
|---|---|
| Customer phone | |
| Customer pin (inside radius) | lat: lng: |
| Customer pin (outside radius) | lat: lng: |
| Test rider name / phone / password | |
| Dish A (name / price) | |
| Dish B (name / price) | |
| Order A UUID / friendly ID | |
| Order B UUID / friendly ID | |
| Batch UUID (if used) | |

---

## 2. Customer paths

### CUS-01 — Browse and cart (P1)
- [ ] Menu loads; unavailable dishes are hidden.
- [ ] Add / increment / decrement / remove updates the cart total.
- [ ] Quantity 20 accepted; 21 refused (server rejects, not silently clamps).
- [ ] Cart survives a page reload.
- [ ] Checkout total = `subtotal − discount + tax + delivery fee`; tax not applied to delivery.

### CUS-02 — Checkout validation (P0)
- [ ] Name < 2 chars, phone not 10 digits, address < 5 chars → refused with a field error.
- [ ] No confirmed pin → cannot place the order.
- [ ] Pin outside `max_delivery_radius` → `Delivery address is outside our service area.`
- [ ] Subtotal below `min_order_amount` → refused with the configured minimum shown.
- [ ] Restaurant toggled offline (`delivery_enabled=false`) → order refused server-side.
- [ ] COD disabled (`NEXT_PUBLIC_ENABLE_COD` not `true`) → `Cash on delivery unavailable…`
- [ ] Tampering with the client total does not change the stored total.

### CUS-03 — COD order (P0)
- [ ] Success page shows `Order Placed!`; cart clears.
- [ ] DB: `order_status='confirmed'`, `payment_status='pending'`, `paid_at` null, `friendly_id` issued.
- [ ] Same cart + details resubmitted / double-clicked → one order (idempotency).

### CUS-04 — Online payment (P0)
- [ ] Test card / UPI succeeds → `confirmed`, `paid`, `razorpay_payment_id`, `paid_at` set.
- [ ] Failed card → order stays `created/pending`; inline failure shown; no success page.
- [ ] Popup dismissed → retry reuses the same Razorpay order (same `razorpay_order_id`).
- [ ] Abandoned unpaid order → auto-cancelled after the auto-reject window (`cancelled_by='auto'`, `payment_status='failed'`).
- [ ] Pay after an auto-cancel → late capture either revives to `confirmed/paid` or sets `requires_refund`; money is never lost.

### CUS-05 — Tracking (P1)
- [ ] Ladder renders `Confirmed → Cooking → Ready → On the Way → Delivered`.
- [ ] Status changes appear within ~10 s (polling, not realtime).
- [ ] At `out_for_delivery` the **Delivery Code** is visible; the rider needs it to close the delivery.
- [ ] A different browser/profile opening the order URL → `Order Not Found` (cookie-scoped).
- [ ] Rider location shows, then degrades to `Rider location unavailable` / `Location updated N min ago` when stale.
- [ ] Delivered order shows the rating prompt; cancelled order does not.

### CUS-06 — Cancellation ladder (P0)
Use one order per stage. `T` = total, `F` = cancellation fee (₹20), `D` = delivery fee.

| Stage | When | Expected entitlement | Also check |
|---|---|---|---|
| 0 | within 30 s of anchor | `T` | no fee; anchor = `paid_at` online, `created_at` COD |
| 1 | after window, no rider | `T − F` | `cancellation_stage=1` |
| 2 | rider assigned, pre-pickup | `T − F − D` | delivery fee retained |
| 3 | out for delivery | `T − F − D` | `order_returns` row + return OTP created |

- [ ] **CUS-06a (P0)** Stage 0 COD: `cancelled`, `cancelled_by='customer'`, `cancellation_refund_amount=T`; no Razorpay call.
- [ ] **CUS-06b (P0)** Stage 1 COD: stored amount `T−20`; `payment_status` stays `pending`; no refund status.
- [ ] **CUS-06c (P0)** Stage 2 COD: stored amount `T−20−D`.
- [ ] **CUS-06d (P0)** Stage 3 with rider: return row `pending`, rider sees the return card, new offers blocked; refund executes immediately in current code.
- [ ] **CUS-06e (P0)** Online stage 0–2: `paid → requires_refund → refund_processing → refunded`; `refunded_amount` matches entitlement minus the real gateway fee for stages 1–3.
- [ ] **CUS-06f (P1)** Empty reason is refused; cancel twice is a success no-op; cancel delivered is refused.
- [ ] **CUS-06g (P1)** Cancel from another session → `Not authorized to cancel this order`.
- [ ] **CUS-06h (P1)** Preview breakdown equals the stored `cancellation_refund_amount`.

> The refund display is gross (`T − F − D`). Execution deducts the provider's actual gateway fee once for online stages 1–3. COD never calls Razorpay and never gets `refunded`.

### CUS-07 — Lost link / recovery (P1)
- [ ] `/track` offers phone recovery; OTP request is rate-limited.
- [ ] Wrong OTP attempts are limited; correct OTP returns the recent orders.
- [ ] Signed tracking link (`/t/<token>`) opens the order; expired/invalid token fails safely.

### CUS-08 — Rating and help (P1)
- [ ] Rating only on delivered, non-refunded orders.
- [ ] 1–5 stars per dish persist; zero stars refused.
- [ ] Re-rating updates rather than duplicates.
- [ ] Help message only on cancelled orders; 500-char cap enforced server-side.

---

## 3. Owner paths

### OWN-01 — Login and session (P0)
- [ ] Logged-out `/admin/*` redirects to `/admin/login`; no data flashes.
- [ ] Wrong password refused; rate limiting engages.
- [ ] Changing the admin password signs out existing admin sessions.

### OWN-02 — Release window and accept (P0)
- [ ] New order is absent from the pending queue for ~30 s after `created_at` (COD) or `paid_at` (online).
- [ ] Accepting inside the window → `Order is still inside the customer free-cancel window — accept it after the window ends.`
- [ ] After the window, **Accept** → `preparing`, `accepted_at` + `prep_deadline` set.
- [ ] Accepting a paid-but-unpaid online order is refused (`Cannot confirm online order until payment is paid`).

### OWN-03 — Ready and dispatch (P0)
- [ ] **Food Ready** only from `preparing`; wrong state refused.
- [ ] Manual **Dispatch** sets `out_for_delivery` and `manual_dispatch=true`, closes the pickup code.
- [ ] Dispatch of a batch dispatches **both** stops.
- [ ] Dispatch of a cancelled-sibling batch self-heals: survivor is dissolved and dispatched solo.
- [ ] Owner cannot mark a rider-held order delivered from the dashboard (`Rider completes delivery — use the rider app`).
- [ ] Owner can mark a riderless order delivered; COD flips to `paid`.

### OWN-04 — Batching (P0)
- [ ] Recommendation chip appears only for eligible pairs: both `preparing|ready`, one rider-held anchor + one unassigned `ready`, route-feasible, rider online, under the 2-active cap.
- [ ] **Combine** → both orders share one `batch_id`, `batch_index` 1/2; both become one trip.
- [ ] Second order is refused if already batched/assigned/not ready.
- [ ] Route failure blocks combine (`Route unavailable — combine blocked`), never batches on a guess.
- [ ] Offline rider → combine refused (`Rider is offline or inactive — trip not dispatched`).
- [ ] Rider at cap → combine refused (`rider already at batch cap`).

### OWN-05 — Held-pair merge (P1)
- [ ] Rider holding exactly 2 unbatched active orders can be merged into one trip.
- [ ] Different riders → `Orders are held by different riders (use normal combine)`.
- [ ] Rider holding 3 active orders → no merge offered.
- [ ] Offline rider → no merge offered (or friendly refusal, not raw SQL).

### OWN-06 — Cancellation, refunds, returns (P0)
- [ ] There is **no owner cancel/reject button**; cancellation is customer or auto-timeout. Do not test for one.
- [ ] Cancelled-orders page classifies Customer / Auto; refund status badges match the DB.
- [ ] Manual **Mark refunded** on a paid online order calls the provider; missing payment id → refused.
- [ ] COD cancelled order cannot be marked refunded (`No refund is due for this order`).
- [ ] Return panel shows the handback OTP; **Confirm food return** resolves and releases settlement pay.
- [ ] **Force close** before 20 minutes refused; after 20 minutes with a reason, optional penalty applies.
- [ ] Penalty amount capped at the stored refund; rider penalty count increments.

### OWN-07 — Rapido (P1)
- [ ] Book on `preparing|ready`, unassigned → `rapido_booked_at` set; app riders no longer see the offer.
- [ ] Double book refused; unbook after dispatch refused.
- [ ] Rapido order stuck >2 h is auto-completed; COD flips to `paid`.

### OWN-08 — Admin surfaces (P1)
- [ ] Menu: add/edit/hide dish, price change, image upload, availability toggle reflected on the customer menu.
- [ ] Offers: only one active per type; expired offer not applied; threshold behaves.
- [ ] Riders: create, deactivate, reset password; deactivated rider cannot accept.
- [ ] Settings: online toggle, hours, prep time, min order, cancellation fee, auto-reject save and take effect.
- [ ] Reports: delivered COD and online revenue counted only when `payment_status='paid'`.
- [ ] Settlements: preview matches delivered earnings + return legs − penalties; rider with active orders cannot settle.

---

## 4. Rider paths

### RDR-01 — Login and availability (P0)
- [ ] Login works; dashboard loads stats and current orders.
- [ ] Online toggle updates `riders.is_online`; offline rider gets no offers.
- [ ] Deactivated rider is refused at next action.

### RDR-02 — Offers (P0)
- [ ] Offer appears for `preparing|ready`, unassigned, non-Rapido, non-stale orders.
- [ ] Accept assigns `rider_id` + `rider_accepted_at`; **status does not change yet**.
- [ ] Two riders race → loser sees `Order already taken or no longer available`.
- [ ] Reject hides the card ~40 s, then it returns.
- [ ] Rider with 2 active orders gets no new offers; with 1 active `out_for_delivery` also gets none.
- [ ] Locked rider (penalty debt or overdue return) gets no offers.

### RDR-03 — Pickup (P0)
- [ ] Before `ready` the pickup entry is disabled (`Waiting for the restaurant to mark the order ready`).
- [ ] Correct 4-digit code → `out_for_delivery`, `pickup_otp_verified_at` set, code closed.
- [ ] Wrong code shows attempts left; 5 wrong → temporary lockout.
- [ ] One correct code on a batch dispatches **both** stops.
- [ ] Start riding without a code is refused.

### RDR-04 — Delivery (P0)
- [ ] Delivery modal asks for the customer’s Delivery Code (new orders require it).
- [ ] Correct code + rider within ~0.2 km with a location fix ≤60 s old → `delivered`.
- [ ] Wrong/missing code → refused with the exact proof message.
- [ ] Rider not at the address → `You are not at the delivery address`.
- [ ] Missing/stale GPS → `Delivery proof missing: rider location unavailable`.
- [ ] COD delivery flips `payment_status` to `paid`; rider totals +1 and earnings credited.
- [ ] Delivering again is an idempotent no-op (no double credit).
- [ ] Batch stop 2 before stop 1 → `Batch: deliver stop 1 first`.

### RDR-05 — Returns (P0)
- [ ] After a stage-3 cancel, rider sees the return card and new offers are blocked.
- [ ] Owner shows the handback code; correct code stamps `handed_back_at` (`status='returned'`).
- [ ] Wrong code attempts limited; expiry requires the owner to re-show.
- [ ] Return leg earning appears in settlement only when `returned`.

### RDR-06 — Earnings and history (P1)
- [ ] Today/week buckets match delivered orders and return legs.
- [ ] Penalty and outstanding debt are visible and reduce the next settlement.
- [ ] History shows delivered, cancelled-after-assignment, and return legs correctly.

---

## 5. System paths

### SYS-01 — Auto-cancel (P0)
- [ ] Confirmed order not accepted within `auto_reject_minutes` → `cancelled_by='auto'`; paid online gets `requires_refund` + stage 0; COD gets `failed`.
- [ ] Unpaid online `created` order past the window → cancelled, `failed`, no refund.
- [ ] Riderless `preparing|ready` past `prep_deadline+15 min` (or `created_at+45 min`) → auto-cancel stage 1 for paid orders.

### SYS-02 — Auto-complete (P1)
- [ ] Riderless Rapido `out_for_delivery` >2 h → delivered; COD `pending|failed → paid`.
- [ ] Rider-assigned stuck orders are **not** auto-completed.

### SYS-03 — Refunds and webhooks (P0)
- [ ] `payment.captured` webhook marks paid; duplicate event is a 200 no-op.
- [ ] `refund.processed` closes `refund_processing → refunded` and sets `refunded_amount`.
- [ ] A missed webhook is closed by the refund-recovery cron (backdate the row if needed).
- [ ] Orphan refund events are logged and acknowledged, not retried forever.

### SYS-04 — Notifications (P2)
- [ ] Rider push fires for a new offer (VAPID configured).
- [ ] Owner sees a new-order / cancelled-order indicator via polling.
- [ ] No push is sent on cancellation/refund by design; WhatsApp outbox skips cancelled and delivered orders.

---

## 6. Cross-actor scenarios (the actual daily run)

Run in this order; each assumes the previous one left no active orders.

### SCN-1 — COD single delivery (P0)
Customer places COD → owner accepts after 30 s → ready → rider accepts → rider enters pickup code → rider enters customer Delivery Code at the pin → delivered.
- [ ] All three UIs agree at each step.
- [ ] DB: `confirmed → preparing → ready → out_for_delivery → delivered`; `payment_status='pending' → 'paid'`.
- [ ] Rider earnings credited; owner report counts the revenue.

### SCN-2 — Online single delivery (P0)
Same as SCN-1 with a Razorpay test payment.
- [ ] `paid_at` anchors both the free-cancel window and the owner release.
- [ ] Refund path is available afterwards.
- [ ] Webhook ledger records the capture.

### SCN-3 — Batch: combine and deliver (P0)
Two ready orders, nearby, one rider-held anchor + one unassigned.
- [ ] Owner combines; one `batch_id`, `batch_index` 1/2.
- [ ] Rider sees one grouped trip; one pickup code dispatches both.
- [ ] Stop 2 delivery refused until stop 1 delivered.
- [ ] Both deliveries credit their own `rider_earning`; both COD orders flip to `paid`.

### SCN-4 — Cancel one leg, pre-pickup (P0)
- [ ] Customer cancels stop 2.
- [ ] Survivor: `batch_id`/`batch_index` null, solo earning/ETA restored, `batches` row deleted.
- [ ] Owner can dispatch the survivor; rider does not see a dead second stop.

### SCN-5 — Cancel both legs (P0)
- [ ] Cancel stop 1 too; both `cancelled`, no `batches` row, no active trip.
- [ ] Money per CUS-06; no refund for COD.

### SCN-6 — Cancel one leg, post-pickup (P0)
- [ ] Both legs are `out_for_delivery`; cancel one.
- [ ] Cancelled leg gets a return row + OTP; the batch row and survivor’s `batch_id` remain (current behavior, not dissolved).
- [ ] Survivor can still be delivered; record exactly what the rider sees.
- [ ] Refund executes immediately; return is tracked separately.

### SCN-7 — Cancellation ladder, four orders (P0)
Four separate orders cancelled at stage 0, 1, 2, 3; one COD and one online per stage where practical.
- [ ] Preview, stored amount, and executed refund all agree per the table in CUS-06.
- [ ] Stage 3 with rider produces a return and blocks new offers.

### SCN-8 — Return, penalty, settlement (P0)
- [ ] Rider returns food with the handback OTP.
- [ ] Owner confirms or force-closes after 20 min with a reason.
- [ ] Penalty is applied once, capped; carry-forward debt is visible.
- [ ] Settlement preview deducts earnings/penalties; cash paid is never negative.

---

## 7. DB checks after every scenario

```sql
-- Current test window
select friendly_id, order_status, payment_method, payment_status,
       total_amount, delivery_fee, discount_amount, tax_amount,
       rider_id, batch_id, batch_index, rider_earning,
       cancellation_stage, cancellation_refund_amount, refunded_amount,
       paid_at, delivered_at, cancelled_by
from orders
where created_at > now() - interval '6 hours'
order by created_at desc;

-- Batch integrity
select batch_id, count(*) , array_agg(batch_index order by batch_index)
from orders
where batch_id is not null
group by batch_id;

-- Returns
select order_id, rider_id, status, return_leg_earning, penalty_amount, handed_back_at
from order_returns
order by created_at desc
limit 10;

-- Rider money
select id, name, total_deliveries, total_earnings, total_settled,
       outstanding_penalty_debt
from riders
where id = '<rider-id>';
```

Invariants:
- [ ] `total_amount = items_subtotal − discount_amount + tax_amount + delivery_fee` (per stored snapshot).
- [ ] Online refund: `refunded_amount <= cancellation_refund_amount <= total_amount`.
- [ ] COD cancelled: no `razorpay_payment_id`, `payment_status` never `refunded`.
- [ ] Batch legs share `batch_id` only while the trip is valid; pre-pickup cancel leaves zero orphans.
- [ ] `rider_earning` present on every delivered and cancelled-after-assignment order.
- [ ] Settlement net = delivered earnings + return legs − penalties; `total_amount >= 0`.

---

## 8. Write risk and cleanup

### Write risk
- Every test order is real revenue, a real license-usage count, and real rider/settlement input.
- Batching, cancellation, and returns write to `orders`, `batches`, `order_returns`, `riders.total_*`, and settlement rows.
- Never run a real weekly settlement just to inspect numbers; use the preview, or a test rider.

### Cleanup
- [ ] Tag every test row (phone prefix / notes) so it is findable.
- [ ] Soft-delete test orders (`deleted_at = now()`), do not hard-delete delivered money rows.
- [ ] Deactivate the test rider; leave real riders untouched.
- [ ] Restore `restaurant_settings` and `app_settings` from the §1.2 snapshot.
- [ ] Remove test dishes, categories, offers, ratings.
- [ ] Confirm no test order is left `preparing|ready|out_for_delivery`.
- [ ] Re-run `select count(*) from orders where deleted_at is null and created_at > now() - interval '1 day';` and reconcile.

---

## 9. Known expectations — do not file these as bugs

| Behavior | Why |
|---|---|
| Status changes lag up to ~10 s | Tracking is server-action polling, not websocket realtime |
| No owner cancel/reject button | Cancellation is customer or auto-timeout; admin action has no UI caller |
| COD cancellation has no `refunded` status | Money was never captured; only entitlement is stored |
| Delivery needs a customer-held code | New orders set `delivery_code_required=true` |
| Online refund is less than the displayed entitlement at stages 1–3 | Provider gateway fee is deducted once at execution |
| Post-pickup batch cancel leaves the batch row | `dissolve_batch` only operates pre-dispatch; post-dispatch is an open product decision |
| No push on cancel/refund | Only new-offer rider pushes exist; WhatsApp skips cancelled/delivered |
| Friendly ID resets at IST midnight | Per-IST-day counter, prefix from `restaurant_profile.order_prefix` |
