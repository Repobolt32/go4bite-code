# Integration regression ports — TEST PLAN

Date: 2026-12-16
Suite: `vitest.integration.config.ts` (hosted Supabase project configured in `.env`)
Canonical sources:
- Archived suite at commit `0f9e361`: `src/tests/integration/webhook-ledger.test.ts`,
  `delivery-proof-invariant.test.ts`, `penalty-carry-forward.test.ts`,
  `settlement-atomic.test.ts`, `rls/rpc-lockdown.test.ts`,
  `whatsapp/outbox.test.ts`.
- Migrations: `20261028000000_delivery_proof_backfill.sql`,
  `20261101000001_webhook_event_status_lifecycle.sql`,
  `20261122000001_webhook_event_processed_note.sql`,
  `20261206000000_penalty_carry_forward.sql`,
  `20261127000003_whatsapp_outbox.sql`.

## Fixtures (unique per run; IDs are created at runtime with the listed prefixes)

- New files use `uniqueSuffix()` / `uniquePhone()`:
  - Webhook ledger: `webhook_events.event_id` = `evt_it_lifecycle_<suffix>`,
    `evt_it_reclaim_<suffix>`, `evt_it_note_<suffix>`; no order rows.
  - Delivery proof: rider `IT-CONSTRAINTS-<suffix>-PROOF-RIDER`, phone `80xxxxxxxx`;
    orders `IT-CONSTRAINTS-<suffix>-PROOF-*`, phones `80xxxxxxxx`.
  - Penalty carry-forward: rider `IT-PEN-<suffix>-RIDER`, phone `80xxxxxxxx`;
    orders `IT-PEN-<suffix>-ORDER`, phone `80xxxxxxxx`; one `order_returns` row per
    order with `status='force_closed'`, `return_leg_earning=0`,
    `penalty_amount=100`, `penalty_reason='IT-PEN-<suffix> penalty'`.
  - Parallel settlement: rider `IT-SETTLE-<suffix>-RIDER`, phone `82xxxxxxxx`;
    no orders needed; RPC calls for week `2025-02-03`..`2025-02-09`.
  - Anon RPC probes: existing `IT-RLS-<suffix>` rider/order/batch fixture plus one
    stale `rider_locations` row (created_at = now − 31 days) for that rider.
  - WhatsApp outbox: orders `IT-OUTBOX-<suffix>-*`, phones `80xxxxxxxx`.
- Runtime IDs are logged in failure output; cleanup locates rows by the same IDs and
  prefixes. Existing files' baseline (`acquireStorefrontBaseline`) snapshots and
  restores singleton settings.

## Steps and expected values

1. `src/tests/integration/webhooks/webhook-ledger.test.ts` — direct `claim_webhook_event` /
   `finalize_webhook_event` RPCs.
   - Claim → `claimed`; immediate claim → `in_flight`; backdate `updated_at` by 11 min →
     `reclaim`; finalize `processed` → `true`; claim → `duplicate`; `attempts` = 2.
   - Claim, finalize `failed` with `transient 500` → `true`; claim → `reclaim`;
     finalize `processed` with note → `true`; row `status='processed'`, `attempts=2`,
     `last_error='payment.captured: no order for razorpay_order_id=rzp_orphan'`.
   - Pass: all returned strings/booleans and DB fields match. Fail: any mismatch/error.

2. `src/tests/integration/db/order-constraints.test.ts` — direct `orders` inserts.
   - `order_status='out_for_delivery'` with no `pickup_otp_verified_at`: rejected,
     message matches `/orders_out_for_delivery_requires_proof|check constraint/i`.
   - Same with `pickup_otp_verified_at=now()`: accepted.
   - Pass: error on first, no error + row id on second. Fail: opposite.

3. `src/tests/integration/settlement/penalty-carry-forward.test.ts` — direct
   `settle_rider_week_with_penalties` RPC with penalty 100.
   - Zero-earnings week `2026-01-05..11`: `total_amount=0`, `total_earnings=0`,
     `penalty_total=100`, `outstanding_penalty_debt=100`; settlement row amounts 0;
     rider `total_settled=0`, `outstanding_penalty_debt=100`; return row
     `penalty_applied_at` set and `penalty_applied_settlement_id` = settlement id.
   - Later earnings: week `2026-01-12..18` earnings 40 → cash 0, debt 60;
     week `2026-01-19..25` earnings 100 → cash 40, debt 0; rider `total_settled=40`.
   - Replay applied week `2026-01-05..11` after those weeks: `total_amount=0`,
     `penalty_total=0`, `outstanding_penalty_debt=0`, `total_settled` unchanged (40),
     exactly one return row has non-null `penalty_applied_settlement_id`.
   - CHECK constraints: setting rider `outstanding_penalty_debt=-1`, `total_settled=-1`,
     `total_earnings=-1`, or settlement `total_amount=-1` returns an error and leaves
     values non-negative.
   - Pass: each assertion. Fail: any mismatch/error.

4. `src/tests/integration/settlement/settlement.test.ts` — 3 rounds × 2 parallel
   `settle_rider_week_with_penalties` calls (args: deliveries 2, earnings 50, bonus 0).
   - Expect one `rider_settlements` row for rider/week, `total_amount=50`,
     `riders.total_settled=50`; replay rounds leave both unchanged.
   - Pass: count 1 and totals 50. Fail: count > 1 or total ≠ 50.

5. `src/tests/integration/rls/anon-lockdown.test.ts` — expand anon probes with
   `join_batch`, `join_batch_held_pair` (14 named args, dummy UUIDs),
   `increment_rider_settlement` (`p_rider_id` fixture, `p_amount=1`), and
   `purge_old_rider_locations`.
   - All return an error matching the denial regex; fixture rider
     `total_settled`/`total_earnings` stay 0; seeded stale `rider_locations` row remains.
   - Pass: denied + oracle unchanged. Fail: call succeeds or fixture mutated.

6. `src/tests/integration/orders/whatsapp-outbox.test.ts` — direct orders insert/update.
   - Consenting confirmed COD order (`whatsapp_opt_in=true`) → exactly 1 outbox row
     (`event_type='order_confirmation'`, `status='pending'`, `attempts=0`, `sent_at=null`);
     status updates (`preparing`, then `out_for_delivery` with pickup proof) keep 1 row.
   - Non-consenting order → 0 rows; consenting cancelled order → 0 rows.
   - Pass: row counts/fields match. Fail: mismatch.

## Write risk

Real writes to the hosted Supabase project: `webhook_events`, `orders`,
`order_items`/`order_returns`/`order_pickup_*` cleanup, `riders`, `rider_settlements`,
`rider_locations`, `whatsapp_outbox`, plus temporary `restaurant_settings` /
`app_settings` / `offers` / `restaurant_profile` changes by existing baseline tests.
No global sweep RPC (`auto_reject_expired_orders`, `force_close_stale_returns`,
`purge_old_rider_locations` as service role) is executed. No real Razorpay / WhatsApp
API calls. Risk is leftover tagged rows if cleanup is interrupted.

## Cleanup

Every new test file deletes its rows in `afterEach`/`afterAll` (`deleteOrder`,
`deleteRider`, `deleteWebhookEvents`, explicit `order_returns` cascade via order delete,
stale location delete) and asserts zero remaining tagged rows where practical. If a
run is interrupted, sweep rows by the `IT-PEN-`, `IT-OUTBOX-`, `IT-CONSTRAINTS-`,
`IT-SETTLE-`, `IT-RLS-`, and `evt_it_` prefixes. Existing baseline restores snapshots in
`finally`.
