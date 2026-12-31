# ADR 0008: Customer unavailable after arrival

## Status

Proposed — in force once a human approves and merges the PR carrying this
record.

- **Date:** 2026-12-31
- **Related:** ADR 0002 (penalty accounting), ADR 0003 (rider trip payout),
  ADR 0004 (separate customer delivery charge from rider payout), ADR 0006
  (rider settlement ledger and reservations), ADR 0007 (restaurant batch
  holds), and `GLOSSARY.md` terms Customer-unavailable case, Customer arrival,
  Call attempt, Customer-unavailable wait, Urgent alert, Customer-unavailable
  evidence, Evidence retention, Dispute, Customer-unavailable declaration.

## Context

A rider who has picked up an order and reached the customer can be unable to
reach them. Before this flow there was no server-verified record of arrival or
contact attempts, no bounded waiting state and alert path, no protected
evidence, and no way to declare the customer unavailable without the rider
silently keeping the food or an owner manually cancelling with an unclear
payout. The flow must protect the customer's refund entitlement, the rider's
base pay and return leg, the restaurant's alert, and the evidence needed to
resolve a dispute, while keeping all rules restaurant-neutral and reusing the
existing stage-3 cancellation, refund, payout, return, and settlement ledger
authority.

## Decision

### Arrival proof and phone scoping

The rider records customer arrival for an assigned `out_for_delivery` order
whose pickup is verified. The rider's trusted location must be fresh — at most
60 seconds old by the database clock — and within 200 metres of the order's
delivery point. Arrival stores the timestamp and rider coordinates on the
order; a repeat call returns the original arrival unchanged. Wrong riders,
unverified pickups, other order states, stale or missing locations, and
locations outside tolerance are refused without writing.

The rider dashboard exposes the customer phone number only while the order is
`out_for_delivery` with verified pickup, or while a pending post-pickup return
still requires handback. It is absent for earlier active states and once the
return is `returned` or force-closed.

### Call attempts and the seven-minute wait

Each tap of the customer call link records a call attempt with sequence and
database timestamp; no telephony call is placed by the system. One attempt is
required to start the wait; two attempts are required to declare.

The wait starts only after arrival and at least one attempt. Starting creates
one customer-unavailable case with `wait_expires_at = wait_started_at + 7
minutes` by the database clock and enqueues the restaurant's urgent alert.
Repeating the start returns the existing case without restarting either
timestamp. While the wait is active the rider may still deliver: delivery
auto-closes the case as resolved/delivered with no cancellation, refund, or
return, and a customer or admin cancellation auto-closes it as
resolved/cancelled.

### Urgent alert dispatch and no-receipt claim

The urgent alert is a durable outbox event (`customer_unavailable_alert`). A
start schedules an immediate dispatch kick; the daily outbox worker remains
the fallback. Dispatch respects messaging consent (withdrawn consent skips the
row), fails visibly when the channel is not configured, records a provider
message id on success, and records retryable or terminal failures without
affecting the wait or declaration. The rider tracker may show the alert as
queued, sent by the provider, or not sent; it never claims the restaurant read
or received it.

### Private evidence with signed access

The call-history screenshot is mandatory for declaration and lives in a
private storage bucket under a path tied to the order and case. Upload is
refused unless the rider owns the active case, the wait has elapsed, the file
is a JPEG, PNG, WebP, or AVIF under 10 MB whose bytes match an allowed image
signature, and the matching extension is used. Refusals do not leave an object
or metadata.

Evidence is readable only through short-lived signed URLs (60 seconds) issued
to the assigned rider or an owner admin. Other riders and anonymous callers
are refused; the bucket is not public. Riders see their own case status,
attempts, alert state, and signed evidence link; owners see the case review
with ordered timeline, attempts, wait boundaries, declaration, alert status,
evidence link, financial outcome, and dispute controls. Evidence upload is
locked once the case is no longer active.

### Seven-day evidence retention and dispute reset

Evidence becomes purge-eligible seven days after resolution by the database
clock, or seven days after a dispute closes when a dispute was closed. An open
dispute blocks purging. Purging removes the storage object, clears the stored
object path, and stamps the purge time; the case, order, attempts, alert,
return, and financial/ledger rows remain. A missing object is treated as
deleted and the path is cleared. A storage failure keeps the path for retry
and is counted as failed. Listing and marking are separate guarded steps: if a
dispute opens between listing and marking, the mark is refused and the path is
retained. Purging is idempotent and the cron endpoint fails closed when
unauthorized or unconfigured.

### Atomic customer-unavailable declaration

Declaration is one locked database transaction. It is allowed only for the
assigned rider when the case is active, the order is out for delivery with
verified pickup, arrival exists, the wait has elapsed, at least two attempts
are recorded, evidence is attached and not purged, and batch rules allow it
(the second stop is refused while the first stop is active). The database
clock is authoritative.

On declaration the transaction:

- marks the case declared with outcome `customer_unavailable`, the refund
  amount, resolution time, and return reference;
- cancels the order with `cancelled_by = customer_unreachable`, reason
  “Customer unavailable after arrival”, cancellation stage 3, and the stage-3
  refund entitlement `total − min(cancellation fee, total) − min(delivery
  fee, remainder)`;
- flags a captured online payment `requires_refund`; unpaid or COD payments
  stay unpaid with no refund. After commit, the existing refund execution path
  runs once; if the provider is unavailable or has no payment reference, the
  order stays `requires_refund` and a warning is returned while the
  declaration remains saved;
- removes return and peak pay from the order payout and keeps the rider's
  stored base pay, recording one `cancelled_after_pickup` earnings-ledger fact
  for that base pay;
- creates one pending return whose clock starts at declaration time
  (`order_returns.created_at = declared_at`) with its return-leg earning
  computed from the existing payout rules, and issues the handback code;
- dissolves a batch through the existing batch-dissolution path so the other
  stop continues independently without losing its own payout.

Retrying after success returns the saved result and creates no second return,
refund, or earning fact. Concurrent declarations serialize so exactly one
declares and one return/refund/fact is created; a delivery-versus-declaration
race resolves to one terminal outcome with no double payout or refund. If
return creation fails, the whole declaration rolls back and a clean retry is
allowed. Return handback verification credits the return-leg ledger fact once
and is idempotent on repeat. The flow reuses existing stage-3 cancellation,
refund, payout, return, and settlement-ledger authority rather than adding a
parallel money path.

## Consequences

**Easier.** A rider has a server-verified, evidence-backed route when a
customer cannot be reached; the owner gets a complete timeline, private
evidence access, dispute control, and a stage-3 financial outcome; and money
movements stay in the existing cancellation, refund, payout, and settlement
ledger code paths.

**Accepted costs.** The flow adds a private storage bucket, a case and attempt
history, an outbox alert type, retention listing/purge work, and extra reads
on rider and owner surfaces. A declaration can refuse to proceed until arrival,
wait, attempts, and evidence are complete, and evidence is deliberately
short-lived after resolution unless a dispute keeps it open.

**Implementation contract.** Keep tolerances, wait length, file limits, and
retention days server-side and restaurant-neutral; use the database clock for
arrival freshness, wait expiry, declaration eligibility, and purge
eligibility; lock declaration and purge races; never weaken the private bucket
or expose long-lived evidence URLs; and keep all cancellation/refund/payout/
return math delegated to the existing stage-3 and settlement-ledger rules.
