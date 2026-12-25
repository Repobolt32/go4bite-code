# ADR 0004: Separate customer delivery charge from rider payout

## Status

Proposed — in force once a human approves and merges the PR carrying this
record (issues #183 and #189).

- **Date:** 2026-12-24
- **Partially supersedes:** ADR 0003's unified-charge premise from issue #68
  (rider payout = customer delivery charge). ADR 0003's trip payout, return
  pay, peak pay, post-pickup cancellation, and visibility rules (D1–D6) remain
  in force.
- **Related:** `GLOSSARY.md` terms Customer delivery charge, Base pay, Rider
  payout, Trip payout.

## Context

**One rate pair drove two different prices.** The owner's flat charge (up to
2 km) and per-km rate (above 2 km) set both what the customer paid for delivery
and what the rider earned. At placement the order froze `delivery_fee` and
`rider_earning`; downstream settlement, owner payouts, reports, rider stats,
earnings history, batch repricing, and fallback recomputation all consumed
those values or the same unified config.

**The coupling blocked delivery pricing.** A free-delivery offer could only
work by zeroing the customer's delivery fee — the same number as the rider's
payout — so the rider would be underpaid by a customer promotion. The owner
also had no way to charge the customer less than the rider earns and fund the
difference themselves. The owner settings form therefore mixed one rate pair
into a single "Customer pays / Rider earns" preview.

**Trips keep their payout rules.** ADR 0003 added base pay + return pay + peak
pay, frozen at placement, with batch combine/dissolve repricing and
cancelled-after-pickup rules. The owner wants those rider compensation rules
unchanged while making customer-facing delivery pricing independently
configurable.

## Decision

### D1 — Two independent configuration pairs

`app_settings` keeps the existing customer delivery charge pair
(`delivery_flat_upto_2_km`, `delivery_per_km_above_2`) and gains an additive
rider base payout pair (`rider_base_flat_upto_2_km`,
`rider_base_per_km_above_2`) with the same flat-up-to-2-km and per-km-above-2-km
shape and independent validation. Existing return pay and peak pay settings are
unchanged. Migrations backfill the rider base pair from the prior unified
values so existing deployments keep their payouts on upgrade; unused legacy slab
columns are ignored and not dropped. Configuration values remain
restaurant-neutral and env-driven; no defaults are hardcoded in this record.

### D2 — Separate pricing and validation paths

Customer delivery charge is calculated with the customer config only; rider
base pay is calculated with the rider payout config only. Trip payout remains
rider base pay + return pay + peak pay (ADR 0003 rules). A free-delivery offer
reduces only the customer delivery charge to zero when its threshold is met and
never reads or mutates rider payout. Validation rejects an invalid or half
pair independently for each role; saving settings immediately invalidates the
cached customer delivery fee so new quotes and orders see the change.

### D3 — Placement freezes the customer charge and the rider payout

At order placement the order stores the customer `delivery_fee` after claimed
offers, `total_amount`, and `discount_amount`, and separately freezes
`rider_earning` plus `rider_base_pay` / `rider_return_pay` / `rider_peak_pay`
from the rider payout config only. Changing the customer delivery charge or
claiming a free-delivery offer changes new customer totals only; it never
changes rider compensation. Saved settings apply to new orders only and leave
existing orders and settlements untouched.

### D4 — Downstream uses frozen rider values or rider payout config only

- Batch combine and dissolve repricing prices each stop from the rider payout
  config plus each order's frozen peak pay (return pay on the final stop only),
  never from the customer delivery charge.
- Post-pickup cancellation keeps the frozen base pay, strips return pay and
  peak pay as today, and prices the return-leg pay with the rider base-pay
  rules from the rider payout config.
- Rider offer, dashboard, earnings, and delivery fallbacks; owner payouts and
  advisories; and settlement breakdown snapshots use frozen order breakdown
  values, falling back only to the rider payout config.
- Reports use the frozen customer `delivery_fee` and frozen `rider_earning`:
  report revenue is `total_amount - delivery_fee` for paid, non-cancelled
  orders; rider payout sums frozen rider earnings for delivered assigned
  orders; net margin is gross `total_amount` minus rider payout. The
  owner-funded gap (customer charge below rider payout) therefore reduces
  margin truthfully without a new accounting column or ledger.
- Penalty accounting, cancellation retention, and carry-forward rules (ADR 0002)
  are unchanged.

### D5 — Owner settings present two separate controls

The owner settings card shows separate **Customer delivery charge** and
**Rider payout** sections, keeps the existing return pay, peak pay, and
operating-hours controls, and previews what the customer pays versus what the
rider earns (including the owner-funded gap) at sample distances.

### D6 — Rejected alternatives

- **Keep the unified charge and add an owner-subsidy column or ledger.** Creates
  new accounting state for a gap the existing report formula already reflects.
- **Only special-case free-delivery offers to protect rider pay.** Leaves the
  owner unable to price the customer delivery charge below rider payout outside
  offers.
- **Read the rider payout config for the customer delivery fee.** Re-couples the
  two prices and makes customer promotions reduce rider compensation.
- **Drop legacy slab columns in the same migration.** Destructive and
  unnecessary; leaving them ignored keeps the change additive.

## Consequences

**Easier.** The owner can set customer-facing delivery pricing independently
from rider compensation and fund full or partial delivery discounts. Free
delivery is visibly owner-funded. Rider pay is invariant to customer charge
changes and offers, and one rider pricing module plus frozen order fields keep
placement, batches, cancellation, fallbacks, settlement, and reports in
agreement. Existing deployments retain payout amounts on upgrade.

**Accepted costs.** The owner carries any gap between customer delivery charge
and rider payout, and reports show the lower margin rather than a separate
subsidy line. Two rate pairs must be configured and validated independently,
and the customer fee cache must be invalidated on save.

**Implementation contract.** Additive migration with rider base pair and
backfill from prior unified values; separate customer charge and rider payout
config modules/parsers; order placement freeze; downstream batch,
cancellation, rider, owner, settlement, and report paths using only rider
config/frozen values; owner settings card split; unit regression plus hosted-DB
integration coverage for placement, batch repricing, cancellation, settlement,
and reports; no new tables or ledger beyond the additive rider base pair
columns in D1, and no dependency changes.
