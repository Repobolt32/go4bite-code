# ADR 0007: Restaurant batch holds

## Status

Proposed — in force once a human approves and merges the PR carrying this
record.

- **Date:** 2026-12-31
- **Amends:** ADR 0005 (ready-only automatic batching) decisions D2, D3, D4,
  D5, D6, D7, and D8
- **Related:** ADR 0003 (rider trip payout — return pay and peak pay), ADR 0004
  (separate customer delivery charge from rider payout), and `GLOSSARY.md`
  terms Restaurant arrival, Batch hold, Hold outcome, Second-order offer, Route
  compatibility, Trip payout.

## Context

ADR 0005's ready-only second-order offer waits until both parcels are ready.
A rider who has already reached the restaurant with one accepted order cannot
be offered a second parcel that is still in the last five minutes of its
preparation estimate, and there is no defined waiting state for a pair accepted
before both parcels are ready. Without that state, accepting a preparing
parcel risks breaching a customer commitment, starting pickup early, or
stranding the second order when the kitchen runs late.

The product needs a bounded, server-enforced hold: a second parcel may join an
arrived rider's active order when both parcels are ready or within five
minutes of their estimate; acceptance starts one fixed five-minute hold; both
parcels must become ready strictly before it ends; otherwise the second parcel
returns to the pool, the original order stays with the rider at its original
pay, and the rest of the trip proceeds solo. The rules must hold with the
rider's phone offline and must not change ADR 0003/0004 money rules, the
two-order cap, or the fixed compatibility constants.

## Decision

This decision amends ADR 0005 D2–D8 as follows; every other rule of ADR 0005
remains in force unchanged.

### Amendment to D2 — Hold-eligible offers at the restaurant

A second-order offer is also produced when the rider has exactly one active
order A, is at the restaurant for A, and automatic batching is enabled. Both
parcels independently pass readiness eligibility: status `ready` (the
preparation estimate is ignored for this readiness check, though the order
remains subject to the 15-minute stale-order rule), or status `preparing` with
a preparation deadline where database time is inside the last five minutes of
the estimate (from five minutes before the deadline through the deadline). A
preparing parcel past its deadline or without a valid deadline is ineligible;
the stale-order grace does not extend this window.

Restaurant presence requires a server-recorded arrival for A within 200 metres
of the restaurant, recorded while the rider's location was fresh (at most 60
seconds old by the database clock), and a location that is still fresh and
near the restaurant at offer and acceptance time. A rider who is travelling to
the restaurant receives no hold offer.

The candidate must be unassigned, from the same non-null restaurant, not
Rapido-booked, not pickup-started, carry no missing-parcel issue, and not be
suppressed for the rider's current trip. No parcel may have started pickup
(pickup verification recorded, rider trip started, or pickup code closed), and
A must not be assigned to a live batch. A trip that gave up a hold after expiry
is suppressed from all further second-order offers for that trip, regardless
of candidate. An offer is non-reserving and declining still suppresses only the
declined candidate for the current trip.

### Amendment to D3 — Hold route and kitchen-wait allowance

Because restaurant presence is confirmed, the rider-to-restaurant leg is zero
in both the solo and batched predictions for a hold offer. The existing
compatibility limits stay fixed: at most two orders, at most five minutes
travel between customers, two-minute handover at the first stop, and each
customer's original deadline (preparation deadline plus original solo travel
plus the five-minute buffer, with the stored-ETA fallback when a deadline is
absent; food-ready time is never a deadline source).

Kitchen waiting and route delay are independent allowances:

- kitchen waiting is at most five minutes; when either parcel is not ready at
  evaluation time the prediction assumes the full five-minute wait before
  leaving the restaurant, and it is zero when both parcels are ready;
- route delay is measured against each customer's solo arrival excluding
  kitchen wait and must not exceed five minutes;
- the predicted arrival including kitchen wait must be on or before each
  customer's deadline.

Both delivery sequences are evaluated deterministically as in ADR 0005. Missing
or stale location, unavailable coordinates, unresolved route or deadline, or
no compatible sequence means no offer; only existing cached or estimated route
data is used.

The automatic-batching switch still governs new hold offers and hold
acceptance. A live hold created while the switch is on continues to natural
resolution after the switch changes; the switch does not retract or extend it.

### Amendment to D4 — Offer presentation for hold offers

A hold offer shows that acceptance starts a restaurant hold, the two
customers' ready-by times, the stop order, and — whenever either parcel is
preparing — the notice “Up to 5 minutes of kitchen waiting”. The offer card
has no countdown. The server countdown and locked-pickup state appear only on
the accepted trip while a hold is live. Combined trip payout, additional
earnings versus the current assignment, and stale-offer/payout revalidation
remain as in ADR 0005 D4.

### Amendment to D5 — Atomic hold acceptance and the live hold

Acceptance of a hold offer revalidates current state, location, arrival, route
compatibility, deadlines, eligibility, and pricing in one locked database
transaction, then writes the batch membership and stop order, assigns the
candidate to the rider, fixes both payouts under the existing pair pricing
(stop 1 base plus frozen peak; stop 2 base plus return pay plus frozen peak),
snapshots both orders' pre-hold payout and batch fields, and creates one hold
whose expiry is the database acceptance time plus five minutes. The settings
switch is re-checked under the same settings lock; when off, acceptance is
refused before any write. Repeated acceptance of the same offer returns the
same hold and never resets its expiry. If both parcels are already `ready` at
acceptance, the hold resolves as succeeded immediately and pickup proceeds
directly.

While a live hold exists, pickup verification, owner dispatch, and
pickup-issue reporting are refused for both parcels with a clear waiting
message; the owner may still mark either parcel ready. The rider has no manual
release or stop switching. Invalid-batch classification and normalization
treat a live hold as a valid pair even when one or both parcels are preparing,
and never dissolve it or recompute a survivor's payout at current rates.

### Amendment to D6 — Hold resolution and per-parcel handover

The database clock is the sole authority for the hold boundary:

- **Succeeded:** both parcels become `ready` strictly before expiry. The same
  transaction records success; both orders keep their batch membership and
  pair payouts; normal per-parcel pickup, dispatch, and delivery resume at
  once. A recorded success is never converted to a timeout later.
- **Expired:** database time is equal to or after expiry with the hold still
  open. Readiness recorded at or after expiry does not save the pair. The
  candidate is unassigned, its batch membership is cleared, and its pre-hold
  pay and batch fields are restored, returning it to the assignment pool with
  its real kitchen status and original deadlines. The original order stays
  assigned solo with its exact pre-hold payout restored from the snapshot,
  and its trip is suppressed from further batching. No order is cancelled and
  no penalty, refund, or food return is created.
- **Cancelled:** a customer, owner, or admin cancellation of either parcel
  during a live hold resolves it in the cancellation path. If the candidate is
  cancelled, the original order stays with the rider solo at its snapshot pay
  and is suppressed. If the original order is cancelled, the candidate is
  released like an expiry with its pre-hold state and kitchen status restored,
  and the survivor is restored from the hold snapshot.

Resolution is durable with the rider offline: any transaction touching either
order or the hold resolves an elapsed hold, and a periodic database job runs
at least every minute. Success, expiry, cancellation, pickup, and dispatch
serialize under locks so one outcome wins and no second outcome, refund, or
timer restart is possible. Hold guards release once the hold is resolved.

### Amendment to D7 — Invalid-batch protection and history

A live hold pair is valid even while either parcel is preparing, so no
normalization, dissolution, or cancellation cleanup path may classify it as an
invalid pre-pickup batch or recompute survivor pay from current rates. Hold
resolution restores survivors from the recorded hold snapshot.

Each hold keeps a durable history row with the rider, both orders, batch,
start and expiry timestamps, resolution time, and outcome (succeeded, expired,
cancelled), retained after the orders are detached or cleaned up. Eligible
arrival triggers a targeted push only to that rider's registered subscriptions,
deduped per rider and order pair; the periodic eligibility check resolves
elapsed holds and fires the same deduped alert when eligibility is found
without a client request. Offers, acceptance, and all timers revalidate server
state, so a late notification can never create an assignment.

### Amendment to D8 — Payout preservation across hold outcomes

Pair pricing on success is unchanged: stop 1 earns base plus frozen peak, the
final stop earns base plus return pay plus frozen peak, and each order's
earnings are frozen. The original order's pre-hold solo payout is snapshotted
at acceptance and restored exactly on expiry or either cancellation; it is
never recomputed with current rates and never reduced merely because a second
parcel was held. An expired or cancelled hold before pickup creates no earning
for the released candidate. ADR 0003's per-order frozen pay and final-stop
return pay and ADR 0004's separation of customer delivery charge from rider
payout remain untouched.

## Consequences

**Easier.** A nearly finished second parcel can join an arrived rider without
risking either customer's commitment or the original order's pay. Owners only
mark parcels ready and see the pairing state; expiry and cancellation repair
themselves without owner intervention or a stranded order.

**Accepted costs.** Second-order eligibility and acceptance gain hold-state
checks, two additional table reads on the owner order list and rider
dashboard, and a per-minute database resolver plus eligibility sweep. Requests
against a live hold are refused rather than partially allowed, and the rider
waits while the kitchen finishes or the hold releases the second parcel.

**Implementation contract.** Keep the fixed hold constants (five-minute hold,
five-minute kitchen wait, five-minute route delay, five-minute preparation
window, 200-metre arrival radius, 60-second location freshness) server-side and
restaurant-neutral; treat the database clock as authoritative; resolve holds
inside the readiness transition, cancellation path, order-touch path, and
scheduled resolver; restore survivors from snapshots in every cleanup path;
and keep the hold history table independent of order/batch deletion.
