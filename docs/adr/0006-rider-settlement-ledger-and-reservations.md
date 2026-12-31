# ADR 0006: Rider settlement ledger and reservations (Phase 1)

## Status

Proposed — in force once a human approves and merges the PR carrying this
record. Implements Spec #219 (tickets #220–#224). Partially supersedes
[ADR 0002](0002-penalty-accounting-cash-paid-carry-forward.md)'s identity
between calculated net payout and cash paid.

- **Date:** 2026-12-30
- **Related:** ADR 0002 (penalty carry-forward), ADR 0003/0004 (rider payout
  components), Spec #219.

## Context

Settlement recomputed one row per rider per week from live orders, cancelled
legs, returns and penalties, then overwrote it on every Settle. Consequences:
a missed week could not be paid, a later recalculation rewrote an earlier
payment's amount/date, owner and rider views disagreed, refund/timestamp
updates could move or repeat an earning, and unpaginated reads dropped
earnings past the API row cap.

## Decision

1. **Immutable earning facts.** Every qualifying event inserts one row in
   `rider_earnings` keyed by `(source_kind, source_id)`:
   - `delivery` — order transitions to delivered; amount and base/return/peak
     components snapshot from the order (`rider_earning`, `rider_base_pay`,
     `rider_return_pay`, `rider_peak_pay`), earned instant = delivery instant.
   - `cancelled_after_pickup` — order transitions or is inserted as cancelled
     with `cancellation_stage` set; earned instant = cancellation transition
     time. Cutover backfill records a legacy cancelled order without a known
     cancellation instant with `earned_at = NULL`, `needs_review = true`, and
     does not infer an approximate date from order timestamps.
   - `return_leg` — `order_returns` transitions to `returned` with a positive
     `return_leg_earning`; earned instant = confirmation/handback instant.

   Triggers capture facts; financial columns are immutable once recorded and
   the delivery trigger records an unknown component set as NULL rather than
   treating partial components as complete. Missing amounts or instants are
   stored as NULL and flagged `needs_review = true` rather than inferred from
   current rates, and missing components stay NULL rather than zero.
   Recorded requests, allocations and payment rows reject mutation and
   deletion in normal operation; allocated earning facts with settlement
   history reject deletion. Pending allocations are removed only by
   `cancel_rider_settlement`. Test fixtures remove ledger rows through a
   direct database connection with replication triggers disabled; no API or
   service-role delete path bypasses these guards.

2. **One authoritative balance.** `get_rider_settlement_position` and
   `list_rider_settlement_positions` compute, in SQL over the complete
   eligible set (no API limit):
   - outstanding known earnings not allocated to any settlement,
   - unapplied and unreserved penalties,
   - `riders.outstanding_penalty_debt`,
   - `cash_payable = max(0, earnings − penalties − debt)`,
   - the active pending reservation, if any,
   - confirmed payments and last payment.

   Owner and rider surfaces read these same values. The owner settlement
   history pages deterministically through legacy settlements, penalties,
   confirmed requests, mirrored legacy details and earning allocations so
   rows past the API page cap are not dropped.

3. **Reservation → payment.** `rider_settlement_requests` stores one active
   `pending` row per rider (`rider_settlement_allocations` records the exact
   earnings, penalties and debt recovery reserved; `order_returns.
   penalty_reserved_settlement_id` marks reserved penalties).
   - `reserve_rider_settlement` locks the rider, returns the existing pending
     reservation on reopen/retry, fixes the eligibility cutoff, and computes
     `cash = max(0, E − P − D)`, `debt_out = max(0, P + D − E)`,
     `debt_recovered = min(D, max(0, E − P))`. New earnings/penalties arriving
     after the cutoff are considered at the next settlement.
   - `confirm_rider_settlement` is idempotent: it verifies the reservation is
     still pending, applies reserved penalties once, sets
     `riders.outstanding_penalty_debt = debt_out`, adds cash to
     `riders.total_settled`, writes one `rider_payments` row when cash > 0,
     and marks the request confirmed. A retry of a confirmed request returns
     the committed result; a cancelled request cannot be confirmed.
   - `cancel_rider_settlement` releases allocations and penalty reservations
     only while pending and records no payment.
   - Zero-cash settlements post penalties/debt without a payment row.
     Payment history, confirmed payment totals/counts and "last cash paid"
     read `rider_payments` only, so a zero-cash settlement never appears as a
     cash payment or overwrites an earlier cash date.
   - Reserved penalties are excluded from unapplied-penalty reads while their
     request is pending and return when it is cancelled.

4. **Periods are IST.** Weeks are Monday–Sunday Asia/Kolkata, inclusive start,
   exclusive next start. Activity views aggregate facts by IST day; the
   all-period outstanding balance is separate and includes past unpaid
   earnings regardless of the week they were earned.

5. **Cutover is additive and repeatable (ticket #224).** Legacy
   `rider_settlements` rows are preserved as historical settlements mirrored
   by `origin = 'legacy_cutover'` requests; earnings they accounted for are
   allocated to them and excluded from the new payable. `run_rider_settlement_cutover`
   locks riders and can be re-run; `get_rider_settlement_reconciliation`
   reports missing amounts/instants, held earnings, allocation/recompute
   variance, orphaned penalties and rider mismatches. Ambiguous legacy values
   are held for review instead of being inferred:
   - a legacy cancelled-order fact with no cancellation instant is held with
     `earned_at = NULL` (no approximate date);
   - known legacy facts whose covered total exceeds the legacy settlement's
     recorded `total_earnings + total_bonus` are held as under-recorded rather
     than allocated against a lower amount.
   The legacy weekly overwrite RPC is retired for riders with settlement/
   payment/ledger history, `reconcile-settlements.js --fix` refuses to repair
   covered history, and `reconcile-rider-ledgers.js` checks legacy plus live
   confirmed payment totals and refuses protected drift. Neither script may
   modify confirmed payments.

## Consequences

- Payments are permanent records: later earnings, penalties or refund updates
  cannot rewrite a confirmed amount or date, and each earning is allocated at
  most once by unique indexes.
- Owner and rider read the same SQL-computed balances across all periods,
  while day/week/month activity remains a separate IST-bucketed view.
- A pending reservation blocks double payment across devices and retries;
  cancelling is explicit and an unresolved confirmation leaves the reservation
  pending for review.
- The legacy weekly overwrite and reconciliation repair scripts are retired
  for covered rows at cutover; legacy rows remain available for audit.
- Historical cancelled or under-recorded legacy facts stay held and visible in
  reconciliation until resolved rather than becoming payable at a guessed
  date/amount.

## Out of scope

Direct repayment interfaces, write-offs, manual partial payouts, receipt
approval, new compensation/penalty rules, production data migration or
deployment.
