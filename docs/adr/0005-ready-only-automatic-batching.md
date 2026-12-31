# ADR 0005: Ready-only automatic batching

## Status

Proposed — in force once a human approves and merges the PR carrying this
record.

- **Date:** 2026-12-28
- **Supersedes:** none
- **Related:** ADR 0003 (rider trip payout — return pay and peak pay), ADR 0004
  (separate customer delivery charge from rider payout), and `GLOSSARY.md`
  terms Automatic batch, Second-order offer, Collected parcel, Pickup started,
  Route compatibility, Trip separation, Return pay, Peak pay, Trip payout.

## Context

A rider could previously hold two orders only when the owner manually combined
them. The manual flow waited on a preparation heuristic, could hold a ready
order while waiting for a second order, added owner merge and recommendation
surfaces, verified and dispatched batches as a whole, and could leave a
survivor blocked after a sibling was cancelled.

The product needs a simple, safe way to give a rider two **ready** orders from
the same restaurant in one trip without delaying either customer. When
compatibility or timely delivery cannot be proved, normal single-order
delivery must continue untouched. Owner workflows must stay limited to
accepting orders, marking ready, and handing over each parcel independently.

Existing payout rules in ADR 0003 remain in force: one frozen trip payout per
order, only the final stop earns return pay, and peak pay stays frozen per
order. The customer delivery charge remains separate from rider payout per
ADR 0004.

## Decision

### D1 — First-order acceptance is unchanged

A rider with no active order accepts a first order through the existing
single-order path, including while the order is still preparing. Automatic
batching neither delays nor blocks that path.

### D2 — Ready-only second-order offers

A second-order offer is generated only when the rider has exactly one active
order and that active order is ready, uncollected, not pickup-started, and not
already batched. A rider with zero active orders receives normal first-order
offers; a rider with two active orders, an out-for-delivery order, or a
preparing first order receives no second-order offer.

The candidate must be ready and uncollected, unassigned, not Rapido-booked,
not pickup-started, and not suppressed for the rider's current trip. Both
orders must have matching non-null restaurant IDs. An automatic batch contains
at most two orders.

Second-order offers are non-reserving. Ignoring an offer leaves the candidate
available to other eligible riders. Declining suppresses that candidate for the
rest of the rider's current active-order trip, using the existing rejection
persistence; declining adds no new storage (the owner batching switch is
covered in D3).

### D3 — Route compatibility, fixed limits, and the owner switch

Compatibility is evaluated on the server with compatibility constants that stay
fixed server-side, not owner settings or settings UI:

- maximum two orders per automatic batch;
- maximum five minutes of travel between the two customers;
- maximum five minutes of additional predicted delivery time per customer
  compared with that customer's solo prediction;
- two minutes of estimated customer handover at the first stop;
- rider location is fresh only when its server-recorded update timestamp is at
  most 60 seconds old.

Both delivery sequences are evaluated. Predictions include rider-to-restaurant
travel in both the solo and batched estimates, so reaching the restaurant is
not counted as batch detour. Existing cached or estimated route conventions
are reused; no new tracking system or billable external routing call is added.

Each customer's deadline derives from their original commitment: original prep
deadline plus original solo travel plus the existing five-minute buffer. When
the prep deadline is absent, the fallback is the accepted/created timestamp
plus stored ETA. Food-ready time is never the deadline source, and batching or
readiness reconfirmation never extends the commitment.

A sequence is compatible only when travel between customers is at most five
minutes, each customer's batched arrival is at most five minutes later than
their solo arrival, and both arrivals are on or before their deadlines. If the
rider location is missing or stale, coordinates are unavailable, the route or a
deadline cannot be resolved, or neither sequence is compatible, batching is
skipped and both orders remain normal independent deliveries.

The best eligible sequence is chosen deterministically (minimizing added delay
and preserving deadline slack) and is used consistently for the offer, the
accepted stop order, pricing, and navigation.

One explicit exception to "not owner settings" is permitted by Spec #226: a
single default-on, reversible owner enable/disable switch for automatic
batching (`app_settings.batching_enabled`, stored on the `'global'` settings
row, boolean not null default true). The switch is not a compatibility constant
and changes none of the fixed limits above. When it is off, no new second-order
offer is generated and second-order acceptance is refused before any write;
idle-rider first-order dispatch is unchanged, and trips already batched
continue to completion. When it is on, the fixed rules above apply unchanged.
A missing settings row or null flag is treated as enabled. Offer polling reads
the switch fresh on every poll; both standalone second-order acceptance
contracts (`accept_second_order_batch_v2` and
`accept_second_order_batch_v2_core` behind v3) check it under the existing
`app_settings` share lock; and the database active-order cap allows two active
orders when on but one when off. The separate `delivery_enabled` restaurant
delivery toggle remains independent and is not a batching switch.

Spec #225's restaurant batch hold builds on this gate: its
automatic-batching-enabled rule requires the switch for new second-order
offers and hold acceptance under the same settings lock, while live holds
existing when the switch changes resolve naturally.

The active-order cap trigger runs only on assignment transitions (INSERT with
a rider ID or UPDATE that changes rider_id to non-null); status-only updates
skip it, so grandfathered pairs can still be delivered or cancelled. Two
residuals are accepted: a non-assignment update that reactivated a terminal
order would bypass the cap (no current application path does this), and a
superseded `join_batch_held_pair` second update is not an assignment transition
but cannot create a new pair because the rider must already hold exactly two
active orders.

### D4 — Offer presentation and quoted payout

The second-order offer appears as an inline, non-blocking card alongside the
normal rider trip view; the first-order offer modal is unchanged. It shows the
combined trip payout and the additional earnings relative to the rider's
current assignment, with accept and decline actions.

Pricing uses existing rules: stop 1 earns base pay plus its frozen peak pay;
stop 2 earns base pay plus return pay plus its frozen peak pay. The offer
carries the active order ID, candidate order ID, chosen stop order, quoted
payout, and a version of the pricing and route context. If pricing, route,
active assignment, or eligibility changes before acceptance, the stale offer is
rejected and refreshed; a different payout is never accepted silently.

### D5 — Atomic second-order acceptance

Second-order acceptance is a separate contract from solo acceptance and never
falls back to solo assignment when its context is stale. Before writing, it
recomputes compatibility and payout and compares them with the displayed offer.

A database transaction locks the rider, active order, candidate, and related
batch rows, then revalidates: the rider still holds the active order, the
candidate is still ready, unassigned, uncollected, and not Rapido-booked,
restaurant IDs match and are non-null, no parcel has started pickup, capacity
is below two, rider eligibility holds, the candidate is not suppressed for the
trip, and no concurrent state change invalidated the offer.

On success the candidate is assigned, an automatic batch is created, both
orders receive batch membership and the chosen stop order, and both payouts are
fixed. Original customer ETA, duration, and timestamps are preserved per order;
only the final stop earns return pay; each order's frozen peak pay is
preserved. On failure both orders are untouched and the caller receives a
stale, conflict, or refusal result to trigger an offer refresh. Retries and
races cannot create a duplicate assignment, batch, or payout.

Concurrent solo acceptance, second-order acceptance, owner dispatch, pickup
verification, and cancellation serialize under the locks so one state change
wins and the other revalidates and rejects. Pickup starting before acceptance
commits prevents the batch; if acceptance commits first, pickup proceeds on the
batched trip.

### D6 — Independent pickup and per-parcel owner dispatch

Each parcel is verified, collected, and dispatched on its own pickup code and
proof. Collecting one parcel never marks the sibling out for delivery and never
dispatches the sibling. The owner can dispatch either ready assigned parcel
without depending on sibling readiness. Once any parcel starts pickup, no order
is added to the trip. A rider can collect either parcel first before pickup
starts, and delivery follows the chosen stop order.

### D7 — Pickup-issue recovery and trip separation

A rider can report a ready, uncollected parcel as uncollectable through a
pickup-issue path that never triggers on a wrong pickup code alone. The report
is accepted only when authoritative state confirms the parcel is ready,
uncollected, and not pickup-verified or out for delivery; a collected or
uncertain parcel is never released.

Before pickup starts, the confirmed uncollectable parcel returns to preparing,
is unassigned and suppressed from offers until the owner reconfirms readiness
with Food Is Ready, while the available parcel stays with the rider as a solo
assignment. After one parcel is collected, only the confirmed uncollected
parcel is detached, reverted, and suppressed; the collected parcel keeps its
rider assignment, status, pickup proof, and delivery obligation.

The customer order is not cancelled and no automatic refund is issued.
Cancellation continues through existing customer/owner cancellation and
post-pickup return/refund flows. Owner readiness reconfirmation preserves the
original commitment and an existing original readiness timestamp; a parcel
becomes offerable only after reconfirmation. Repeated pickup-issue reports or
reconfirmations are safe and idempotent.

### D8 — Payout preservation and solo restoration

Settlement remains frozen per order and summed; no running ledger is added.
Only the final stop in a surviving batch earns return pay, and peak pay stays
frozen per order. Trip separation and cancellation restore the surviving
active parcel's solo payout, duration, and ETA through the existing pricing
helper, using frozen peak pay (legacy null peak as zero) and the stored
distance/route fallback. Delivered or cancelled order earnings are never
rewritten, delivery credit remains once-only, and return pay is not restored to
a non-final stop.

### D9 — Legacy invalid batches and safe normalization

A normal partial pickup (one collected/out-for-delivery parcel plus one ready,
uncollected sibling) is valid and is never treated as an invalid legacy state.
Only genuinely invalid pre-pickup batch metadata is repaired: orphan membership
with no sibling, a cancelled/non-ready/held member before pickup, or stale
cancelled sibling metadata. Repair happens transactionally on a write action
that touches the order; reads and polling never mutate batch state. Batch rows
containing a collected, out-for-delivery, delivered, or uncertain parcel are
left for explicit pickup-issue, cancellation, or delivery flows. No bulk data
repair migration is introduced.

### D10 — Deployment and legacy RPC retirement

Changes are additive first: the new automatic-batch acceptance and per-parcel
contracts ship while existing manual join, batch-wide pickup verification,
batch-wide dispatch, and pre-pickup dissolve RPCs remain callable during the
deployment window. Deploy the application so no owner merge or recommendation
path remains, verify live dependencies, then remove the superseded RPCs in a
separate destructive contract migration only after explicit confirmation.
Old manual owner batching paths may not bypass route compatibility.

The contract migration is
`supabase/migrations/20261228000006_retire_superseded_batch_rpcs.sql`. Its exact
expand/contract order, read-only dependency re-check, backup/approval gate, and
post-drop smoke checks are documented in
[`docs/plans/2026-12-28-spec-208-batch-rpc-contract-RUNBOOK.md`](../plans/2026-12-28-spec-208-batch-rpc-contract-RUNBOOK.md).
Apply it only through the repository runner with
`APPLY_DESTRUCTIVE_MIGRATIONS=1 node scripts/apply_migrations.mjs`, never
`supabase db push` or other version-ordered tooling: its filename
`20261228000006` sorts before later additive migrations (`20261228120000`,
`20261228130000`, `20261229000000`), and the runner keeps it last and skips it
on default runs. The migration is prepared but not applied automatically or to
production by the Spec #208 implementation work.

## Consequences

**Easier.** Riders get a timely second-order offer without owner intervention;
owners keep only accept, ready, and per-parcel handover; customers get more
predictable commitments because batching is skipped unless compatibility is
proved; payouts continue to use one shared pricing contract.

**Accepted costs.** Compatibility evaluation runs on offer polling and again at
acceptance, and acceptance needs a dedicated transactional database contract
with explicit refusal reasons. Stale offers reject and refresh rather than
silently re-pricing. The legacy RPC surface temporarily coexists until the
contract migration lands.

**Implementation contract.** Keep fixed compatibility constants in one shared
server-side module; enforce structural invariants (readiness, restaurant match,
collection state, capacity, assignment, pickup-started state) in the database
function; keep restaurant-specific values out of code and migrations; preserve
first-order and payout contracts; test compatibility, pricing, stale offers,
concurrency races, independent pickup, recovery, and separation against the
hosted test database.
