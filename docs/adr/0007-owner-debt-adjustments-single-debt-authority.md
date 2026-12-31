# ADR 0007: Owner debt adjustments on a single debt authority

## Status

Proposed — in force once a human approves and merges the PR carrying this
record. Implements Spec #225 workstream C (tickets #243–#245). Narrowly amends
ADR 0002 decision D5 and the out-of-scope note in ADR 0006.

- **Date:** 2026-12-31
- **Related:** ADR 0002 (penalty carry-forward, D5), ADR 0006 (rider
  settlement ledger and reservations), Spec #225.

## Context

Phase 1 (ADR 0006) made earning, settlement request, allocation and payment
rows the canonical financial facts. It left `riders.outstanding_penalty_debt`
as the single positive amount a rider owes, recovered only by future
settlement earnings. The owner still needs to record a cash repayment received
outside Go4Bite, waive all or part of a debt, and later correct a recorded
mistake with an audit trail.

ADR 0002 D5 rejected a per-rider running ledger whose sum is the balance,
because a second balance authority beside settlement facts can drift and
invites negative balances. Recording owner adjustments does need permanent
history, but it must not turn that history into a second authority or let an
adjustment touch debt already reserved by a pending settlement. Pending
settlements are themselves immutable snapshots created by
`reserve_rider_settlement` and committed or cancelled explicitly; debt
movements may arrive during that pending window.

## Decision

1. **One authoritative balance, with immutable movement facts beside it.**
   `riders.outstanding_penalty_debt` remains the single authoritative debt
   balance. It is changed only atomically inside SQL functions that hold a
   `FOR UPDATE` lock on the rider row: confirmed settlement recovery and
   owner debt adjustments. `rider_debt_movements` stores permanent facts about
   each adjustment or earnings deduction (rider, type, signed amount, reason
   or reference, recorded-by role, database timestamp, linked settlement or
   original entry, and the balance after the movement for audit). The movement
   rows do not sum to a second balance and are never edited or deleted; owner
   and rider views and eligibility consumers all read the same rider balance.
   This narrowly amends ADR 0002 D5: an append-only movement history is
   allowed for adjustments and settlement deductions, but it is not a second
   money authority and confirmed settlement/payment facts remain canonical.
   ADR 0006's "direct repayment interfaces, write-offs" out-of-scope note is
   superseded for this narrow owner-adjustment surface.

2. **Movement types and rules.** Every movement is stored in two-decimal
   rupee arithmetic and validated by the database function as well as the
   action:
   - `settlement_earnings_deduction` is created only by confirming a Phase 1
     settlement when it recovers reserved debt. It is read-only in owner and
     rider history.
   - `repayment` is a positive amount no greater than adjustable debt, with an
     optional note/reference.
   - `waiver` is a positive amount no greater than adjustable debt, with a
     mandatory reason.
   - `correction` is a non-zero signed amount with a mandatory reason and a
     reference to an existing entry, penalty, or settlement belonging to the
     same rider. A positive correction increases debt; a negative correction
     reduces only adjustable debt and never below zero or the reserved amount.
     No earlier settlement, payment, penalty, or adjustment row is changed;
     the correction stores its link to the referenced fact.

3. **Pending-settlement reservation rule.** Creating a pending settlement
   records the exact amount of outstanding debt reserved for recovery on
   `rider_settlement_requests` (mirrored in the request snapshot). While it is
   pending, `adjustable debt = outstanding debt − debt reserved by open pending
   settlements`. Any repayment, waiver, or negative correction that would
   reduce debt below the reserved amount is refused with the message
   "Amount exceeds adjustable debt. Confirm or cancel the pending settlement
   first." Positive corrections are additive and allowed because they do not
   reduce reserved debt. Confirm commits the reserved recovery against the
   current debt and records one settlement deduction movement; the remaining
   balance is adjustable. Cancel releases the reservation with no payment and
   makes the full debt adjustable. Adjustments never change a pending
   request's amounts or coverage, and a pending settlement never absorbs debt
   that was already repaid or waived (only debt above the reservation can be
   adjusted while pending).

4. **Idempotency and concurrency.** Every owner adjustment carries a client
   request identifier unique per rider. A retry or duplicate submission
   returns the original saved entry with `duplicate: true` and records nothing
   twice. Adjustments and confirmation serialize on the rider row and
   authoritative balance, so simultaneous submissions can record at most the
   remaining adjustable amount and a refused request leaves no partial state.

5. **Authorization and read surfaces.** Only an authenticated owner session can
   post adjustments; the RPC is executable by the service role only. A rider
   can read only their own balance and history through the rider session check
   and cannot post. Entries record the owner role and database timestamp;
   individual operator identities are out of scope. Owner settlement views and
   the rider earnings area show the same balance, reserved and adjustable
   amounts, and read-only movement history with running balance and distinct
   movement types. Clearing the last debt lifts the debt-based offer lock
   through the shared balance while other restrictions such as an overdue
   pending return still apply. Adjustments never change online state, active
   deliveries, pending returns, earnings, or rider deactivation.

## Consequences

- Owner adjustments are additive facts; the debt field, settlement requests,
  payments, penalties, and earnings stay auditable and earlier facts are
  immutable.
- A pending settlement's debt recovery is protected from owner reductions until
  the owner confirms or cancels it, while positive corrections can still
  record newly discovered debt.
- Database integration against the hosted test database is the proof for
  ledger, reservation, concurrency, idempotency, immutability and eligibility
  behavior; unit tests cover the arithmetic and validation, component tests
  cover both UI surfaces, and one cross-role browser test covers the shared
  journey.
- Future debt-affecting features must update `riders.outstanding_penalty_debt`
  under the same rider lock and write an immutable movement fact for any
  manual adjustment; they must not derive a competing balance from the
  movement table.
