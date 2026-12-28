-- Spec #208 / Ticket #212: pickup-issue recovery before pickup.
--
-- Additive only. Legacy batch RPCs (join_batch, join_batch_held_pair,
-- verify_pickup_code, dispatch_pickup_order, dissolve_batch) remain intact
-- until the contract ticket (#216).
--
-- Adds the nullable pickup_issue_at marker on orders and the atomic
-- report_pickup_issue function for single-order and pre-pickup batch recovery:
--   * locks the target order, same-batch orders in id order, the batch row,
--     the rider row, and the same per-rider advisory lock used by accepts
--   * refuses collected/verified/out-for-delivery/started/uncertain parcels
--     with explicit reasons (not_found, not_assigned, already_collected,
--     pickup_started, invalid_state, conflict)
--   * returns the target parcel to preparing/unassigned with pickup_issue_at
--     set, preserving customer commitment/history timestamps and food_ready_at
--   * for a pre-pickup batch keeps the available sibling with the rider as a
--     solo assignment, clears batch membership for every member, restores the
--     survivor's solo payout/duration/ETA while preserving frozen peak pay,
--     and deletes the batch row after clearing memberships (FK RESTRICT)
--   * never cancels, refunds, or rewrites delivered/cancelled earnings

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS pickup_issue_at TIMESTAMPTZ;

COMMENT ON COLUMN public.orders.pickup_issue_at IS
  'Set when a rider reports a ready, uncollected parcel cannot be collected; cleared when the owner reconfirms readiness (Food Is Ready). Suppresses offers while set.';

CREATE OR REPLACE FUNCTION public.report_pickup_issue(
  p_order_id UUID,
  p_rider_id UUID,
  p_survivor_earning NUMERIC DEFAULT NULL,
  p_survivor_base_pay NUMERIC DEFAULT NULL,
  p_survivor_return_pay NUMERIC DEFAULT NULL,
  p_survivor_duration_seconds INTEGER DEFAULT NULL,
  p_survivor_eta_minutes INTEGER DEFAULT NULL
) RETURNS TABLE (
  ok BOOLEAN,
  reason TEXT,
  released_order_id UUID,
  survivor_order_id UUID,
  batch_deleted BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_seed_batch_id UUID;
  v_batch_id UUID;
  v_rider_id UUID;
  v_status TEXT;
  v_pickup_verified_at TIMESTAMPTZ;
  v_rider_started_at TIMESTAMPTZ;
  v_pickup_issue_at TIMESTAMPTZ;
  v_survivor_id UUID;
  v_survivor_rider_id UUID;
  v_batch_existed BOOLEAN := false;
BEGIN
  IF p_order_id IS NULL OR p_rider_id IS NULL THEN
    RETURN QUERY SELECT false, 'invalid_request'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  IF (p_survivor_earning IS NOT NULL AND p_survivor_earning < 0)
     OR (p_survivor_base_pay IS NOT NULL AND p_survivor_base_pay < 0)
     OR (p_survivor_return_pay IS NOT NULL AND p_survivor_return_pay < 0)
     OR (p_survivor_duration_seconds IS NOT NULL AND p_survivor_duration_seconds < 0)
     OR (p_survivor_eta_minutes IS NOT NULL AND p_survivor_eta_minutes < 0) THEN
    RETURN QUERY SELECT false, 'invalid_payout'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Discover the batch (if any) before locking so all members are locked in
  -- deterministic id order (matches accept_second_order_batch).
  SELECT o.batch_id
    INTO v_seed_batch_id
    FROM public.orders o
   WHERE o.id = p_order_id;

  PERFORM 1
    FROM public.orders o
   WHERE o.id = p_order_id
      OR (v_seed_batch_id IS NOT NULL AND o.batch_id = v_seed_batch_id)
   ORDER BY o.id
   FOR UPDATE;

  SELECT o.batch_id, o.rider_id, o.order_status, o.pickup_otp_verified_at,
         o.rider_started_at, o.pickup_issue_at
    INTO v_batch_id, v_rider_id, v_status, v_pickup_verified_at,
         v_rider_started_at, v_pickup_issue_at
    FROM public.orders o
   WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'not_found'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- If batch membership changed before our lock, lock the current members too.
  IF v_batch_id IS NOT NULL AND v_batch_id IS DISTINCT FROM v_seed_batch_id THEN
    PERFORM 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
     ORDER BY o.id
     FOR UPDATE;
  END IF;

  IF v_rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT false, 'not_assigned'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Only a held, ready, uncollected parcel with no pickup/verification
  -- progress may be reported. Closed pickup codes and rider_started_at mean
  -- dispatch/verification already touched the parcel (uncertain/in progress).
  IF v_status IN ('out_for_delivery', 'delivered') OR v_pickup_verified_at IS NOT NULL THEN
    RETURN QUERY SELECT false, 'already_collected'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  IF v_rider_started_at IS NOT NULL THEN
    RETURN QUERY SELECT false, 'pickup_started'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_pickup_codes c
     WHERE c.order_id = p_order_id
       AND c.closed_at IS NOT NULL
  ) THEN
    RETURN QUERY SELECT false, 'pickup_started'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  IF v_pickup_issue_at IS NOT NULL OR v_status <> 'ready' THEN
    RETURN QUERY SELECT false, 'invalid_state'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Lock batch row after orders, then rider row + same per-rider advisory lock
  -- used by accept_second_order_batch (consistent lock ordering).
  IF v_batch_id IS NOT NULL THEN
    PERFORM 1 FROM public.batches b WHERE b.id = v_batch_id FOR UPDATE;
    v_batch_existed := FOUND;
  END IF;

  PERFORM 1 FROM public.riders r WHERE r.id = p_rider_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtext(p_rider_id::text));

  -- Single-order parcel (or orphan/no batch membership): revert it in place.
  IF v_batch_id IS NULL THEN
    UPDATE public.orders o
       SET order_status = 'preparing',
           pickup_issue_at = now(),
           rider_id = NULL,
           rider_phone = NULL,
           rider_accepted_at = NULL,
           batch_id = NULL,
           batch_index = NULL
     WHERE o.id = p_order_id
       AND o.rider_id = p_rider_id
       AND o.order_status = 'ready'
       AND o.pickup_otp_verified_at IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'report_pickup_issue: concurrent change' USING ERRCODE = '40001';
    END IF;

    RETURN QUERY SELECT true, 'recovered'::text, p_order_id, NULL::UUID, false;
    RETURN;
  END IF;

  -- Any collected/started parcel in the batch means pickup has started:
  -- post-pickup separation is a separate contract and must never release a
  -- possibly collected parcel here. A cancelled member is not collected.
  IF EXISTS (
    SELECT 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
       AND o.order_status <> 'cancelled'
       AND (
         o.pickup_otp_verified_at IS NOT NULL
         OR o.rider_started_at IS NOT NULL
         OR o.order_status IN ('out_for_delivery', 'delivered')
         OR EXISTS (
           SELECT 1
             FROM public.order_pickup_codes c
            WHERE c.order_id = o.id
              AND c.closed_at IS NOT NULL
         )
       )
  ) THEN
    RETURN QUERY SELECT false, 'pickup_started'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- The surviving active sibling (if any) must belong to the same rider.
  SELECT o.id, o.rider_id
    INTO v_survivor_id, v_survivor_rider_id
    FROM public.orders o
   WHERE o.batch_id = v_batch_id
     AND o.id <> p_order_id
     AND o.order_status <> 'cancelled'
   ORDER BY o.id
   LIMIT 1;

  IF v_survivor_id IS NOT NULL AND v_survivor_rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT false, 'conflict'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Membership first (FK is ON DELETE RESTRICT), then restore survivor and
  -- revert the reported parcel. Customer timestamps, prep_deadline,
  -- eta_minutes/duration_seconds on the reported parcel, original
  -- food_ready_at, and frozen rider_peak_pay on both are left untouched.
  UPDATE public.orders o
     SET batch_id = NULL,
         batch_index = NULL
   WHERE o.batch_id = v_batch_id;

  IF v_survivor_id IS NOT NULL THEN
    UPDATE public.orders o
       SET rider_earning = COALESCE(p_survivor_earning, o.rider_earning),
           rider_base_pay = COALESCE(p_survivor_base_pay, o.rider_base_pay),
           rider_return_pay = COALESCE(p_survivor_return_pay, o.rider_return_pay),
           duration_seconds = COALESCE(p_survivor_duration_seconds, o.duration_seconds),
           eta_minutes = COALESCE(p_survivor_eta_minutes, o.eta_minutes)
     WHERE o.id = v_survivor_id;
  END IF;

  UPDATE public.orders o
     SET order_status = 'preparing',
         pickup_issue_at = now(),
         rider_id = NULL,
         rider_phone = NULL,
         rider_accepted_at = NULL,
         batch_id = NULL,
         batch_index = NULL
   WHERE o.id = p_order_id
     AND o.rider_id = p_rider_id
     AND o.order_status = 'ready'
     AND o.pickup_otp_verified_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'report_pickup_issue: concurrent change' USING ERRCODE = '40001';
  END IF;

  IF v_batch_existed THEN
    DELETE FROM public.batches b WHERE b.id = v_batch_id;
  END IF;

  RETURN QUERY SELECT
    true,
    'separated'::text,
    p_order_id,
    v_survivor_id,
    v_batch_existed;
END;
$$;

REVOKE ALL ON FUNCTION public.report_pickup_issue(
  UUID, UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.report_pickup_issue(
  UUID, UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER
) TO service_role;
