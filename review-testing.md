# Owner review — findings and dispositions

- **Reported:** 2026-12-13 (owner walkthrough of the live app)
- **Updated:** 2026-12-14 (owner decisions recorded)

## Summary

| # | Area | Status | Tracker |
|---|------|--------|---------|
| 1 | Return-to-restaurant card and cancelled-order details | Fixed (merged) | #107 / PR #117 |
| 2 | Rider earnings not updating | Fixed (merged) | #108 / PR #115, #120 / PR #122 |
| 3 | Refund confirmation | Open | #109 (PR #128 blocked) |
| 4 | Meaning of customer order numbers | Answered — no change | — |
| 5 | Page load time | Open — needs measurement | no ticket |
| 6 | New-order bell behaviour | Left as-is | owner side #111 merged; rider side #110 left open |
| 7 | Batching minimum-distance rule | Closed — current rule is fine | removed |
| 8 | Rider OTP and dispatch latency | Closed — left as-is | removed |
| 9 | Owner ratings panel | Open — narrowed to average only | #113 |
| 10 | Rider location stuck | Closed — left as-is | removed (no ticket) |

---

## 1. Return-to-restaurant card and cancelled-order details

**Finding:** When an order is cancelled after pickup, the rider's "Return to restaurant" card did not show the order number, customer name, or phone. The cancelled-orders section in admin also lacked these details, so rider and owner had no shared reference at handover.

**Disposition — Fixed (merged).** The rider card now shows the friendly order ID, customer name, phone, cancel reason, customer help message, and handback OTP. The admin cancelled-orders list shows the friendly order ID, customer name, phone, and refund status. Shipped in #107.

## 2. Rider earnings not updating

**Finding:** Rider earnings were not updating. Cancelled-after-pickup pay existed in the database but was not visible on the rider UI, the payout card did not account for penalties or carried debt, and the history tab appeared empty.

**Disposition — Fixed (merged).** Cancelled-after-pickup pay is now shown as a line item (#108), and the payout card is reconciled with applied penalties and carried debt (#120). The settlement parity test fix is pending in #125.

## 3. Refund confirmation

**Finding:** The owner asked how a refund is confirmed — whether the app reads a provider webhook or simply moves the order to the Refunded section. Suggested test: create an order with a failed refund and verify the outcome.

**Disposition — Open (#109).** Keep the provider-confirmed rule: an order is marked refunded only after Razorpay confirms `processed`; subscribe the live webhook to refund events; refuse COD refunds server-side. PR #128 is open and blocked by failing CI.

## 4. Meaning of customer order numbers

**Finding:** The owner asked why customers see `#01`, `#02` numbers and on what basis they are assigned — whether they represent the number of orders that customer has placed.

**Disposition — Answered, no change.** The number is a global per-day serial (`ORD-0001`, reset every IST day), not a personal order count. Relabelling is optional; no code change was made.

## 5. Page load time

**Finding:** Pages take a very long time to load.

**Disposition — Open, untracked.** Measure first (surface, TTFB, render, hydration, first paint) before changing anything; no ticket exists yet.

## 6. New-order bell behaviour

**Finding:** Two issues: the rider's new-order bell rings late after the owner accepts an order, and the owner's bell keeps ringing after going offline or leaving the dashboard.

**Disposition — Left as-is (owner decision, 2026-12-14).** The owner-side fix (silence the bell when offline or the tab is hidden) is merged in #111. The rider-side latency issue (#110) is left open and untouched. No further action.

## 7. Batching minimum-distance rule

**Finding:** The owner asked whether batching follows a minimum-distance rule for the two delivery locations.

**Disposition — Closed; not an issue (owner decision, 2026-12-14).** The current delay-based rule (added ETA within 10 minutes, maximum two orders) is acceptable. Do not change it. Issue #112 was removed from the tracker.

## 8. Rider OTP and dispatch latency

**Finding:** In the rider app, verifying the pickup OTP takes about 20 seconds, and order dispatch takes 35+ seconds.

**Disposition — Closed; left as-is (owner decision, 2026-12-14).** No change. Issue #127 was removed from the tracker.

## 9. Owner ratings panel

**Finding:** Customer ratings and comments are dumped into the owner dashboard as a raw feed for every dish.

**Disposition — Open (#113), scope narrowed (owner decision, 2026-12-14).** Show only the per-dish average rating — no raw comments, no detail view, no trend, and no distribution. Replace the unbounded row scan with a SQL aggregate. Issue #113 was updated to this scope.

## 10. Rider location stuck

**Finding:** While the rider was moving (tested with a simulation app), the location marker stayed stuck at the first position and updated only about a minute later.

**Disposition — Closed; left as-is (owner decision, 2026-12-14).** No change. Removed from the tracker; no open ticket remains.
