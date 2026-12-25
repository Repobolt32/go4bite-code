# ADR 0003: Rider trip payout — return pay and peak pay

## Status

Proposed — in force once a human approves and merges the PR carrying this
record.

- **Date:** 2026-12-21
- **Supersedes:** none (extends the unified delivery charge decision, issue #68)
- **Partially superseded by:** ADR 0004 — the unified-charge premise (rider
  payout = customer delivery charge) is replaced by separate customer delivery
  charge and rider payout configs. The trip payout, return pay, peak pay,
  cancellation, and visibility rules (D1–D6) remain in force.
- **Related:** `GLOSSARY.md` terms Base pay, Return pay, Peak pay, Trip payout,
  Return leg pay.

## Context

**Rider payout is currently the customer delivery charge.** The owner sets one
flat charge (up to 2 km) and one per-km rate (above 2 km); that same number is
the customer's delivery fee and the rider's payout. *(Superseded premise:
ADR 0004 decouples rider payout from the customer delivery charge; the rules in
this record remain in force.)* It is frozen onto the order
as `orders.rider_earning` at placement, and every downstream surface sums it:
settlement, owner payouts, reports, rider stats, earnings history, and history.
The rider app's offer surfaces do not always read the stored value — the offer
modal falls back to recomputing from distance with default rates when
`getOffersForRider` does not return the stored earning.

**Batches recompute per-stop pay.** Combine and dissolve paths reprice each
stop with the shared pricing module, so any payout rule must live in one
function and be applied on those paths too.

**A different "return" already exists.** Cancelled-after-pickup orders pay a
return leg earning for the rider bringing food back to the restaurant. That
concept is unrelated to paying a rider for the empty trip from a completed
delivery back to the restaurant.

**The owner wants two additions.** Pay for the return distance from the final
delivery point back to the restaurant at an owner-set per-km rate, and a fixed
per-order bonus during an owner-set peak window. Both are toggleable by the
owner. The rider should only see the resulting price.

## Decision

### D1 — Trip payout = base pay + return pay + peak pay, frozen at placement

For each order:

```
trip payout = base pay
            + return pay   (when return pay is enabled and applicable)
            + peak pay     (when peak pay is enabled and the order is in the window)
```

The total is fixed at order placement and stored in the order's existing
`rider_earning` field, exactly as base pay is today. The three components are
also stored as separate columns on the order so the owner can audit them. Every
existing sum that reads `rider_earning` keeps working and now includes the two
new components.

### D2 — Return pay: stored distance, owner rate, last stop only

Return pay is `round(distance_km × owner return rate per km)` where
`distance_km` is the order's stored restaurant-to-drop distance, treated as
symmetric for the way back. It applies at every distance (there is no flat
slab for the return leg). No extra route lookup is made and no GPS check
verifies the rider actually drove back; the pay is credited when the delivery
is completed.

In a batched trip the rider returns to the restaurant once, from the final
stop, so only the last stop earns return pay (based on the last stop's
distance). Combining or dissolving a batch reprices the stops through the same
pure pricing function so the last stop always carries it. The owner has a
toggle and a whole-rupee per-km rate. The toggle is off by default.

### D3 — Peak pay: placement time in a single daily IST window

The owner configures one daily recurring window in IST (start before end; same
every day), a fixed whole-rupee amount per order, and an on/off toggle (off by
default). An order earns peak pay when the order was placed inside the window
(`created_at` converted to IST) and peak pay was enabled at that moment. The
amount is frozen at placement like base pay. Peak pay is per order: each stop
of a batched trip that was placed in the window earns its own peak pay.
Changes to the window, amount, or toggle apply to new orders only.

### D4 — Cancelled-after-pickup orders keep base pay only

A cancelled-after-pickup order pays its frozen base pay plus the existing
return leg pay for handing the food back. Return pay and peak pay are dropped
when an order is cancelled after pickup — neither was earned by completing a
delivery.

### D5 — Rider sees the total; owner sees the components

Rider surfaces (offer popup, push notification body, active order card,
delivery confirmation, history, earnings) show only the trip payout total as
one price. They never label a bonus, a return component, a peak window, or a
rate. The stored trip payout is the single server-side source the rider
surfaces display.

Owner settlement surfaces show per-rider **Base pay**, **Return pay**, **Peak
pay**, and the **Final payable / Cash paid** after penalties and carried debt;
the three component sums are snapshotted on each settlement row so settlement
history can show them.

Hiding the peak concept from riders is a UI/API rule, not a security boundary.
The settings stay in the existing global settings row alongside the delivery
rates, edited on the Delivery & payouts settings tab.

### D6 — Rejected alternatives

- **Fresh Google route for the return distance.** A billable call per order for
  the reverse of a route already measured; the stored distance is symmetric
  enough for the payout rule.
- **Peak pay judged by accept or delivery time.** Either makes the amount shown
  in the offer an estimate that can change after the rider accepts; placement
  time keeps the promised amount final.
- **Return pay on every stop of a batch.** Pays twice for a single return trip.
- **Paying return pay or peak pay on cancelled trips.** Neither was earned.
- **Storing the new settings in a separate owner-only table.** Hiding from
  riders is not a secrecy requirement; a second settings store adds a second
  source of truth for payout configuration for no product benefit.
- **An additive running ledger for payouts.** Rejected by ADR 0002; payouts
  stay frozen per order and summed by settlement.

## Consequences

**Easier.** One pure pricing function owns base pay, return pay, and peak pay,
so placement, batch combine/dissolve, and fallback recomputation agree. Existing
surfaces that sum the order's rider earning automatically include the additions
and the owner's margin report stays truthful.

**Accepted costs.** Rider payout can now exceed the customer delivery charge;
the owner carries the difference. Batch combine/dissolve and cancellation must
reprice or strip components or the frozen total drifts from the rules. The
rider offer payload must carry the stored total instead of client-side
recomputation.

**Implementation contract.** Add additive migrations for payout settings and
order/settlement breakdown columns; put the rules in the shared payout module
and validation; reprice stops on batch combine/dissolve; strip return pay and
peak pay on post-pickup cancellation; return the stored total in rider offer
data and use it in the offer modal, active order, push body, history, and
earnings; show components and final payable in the owner settlement table;
cover the pricing, window boundary, batch, cancellation, and settlement paths
with unit and DB/route tests.
