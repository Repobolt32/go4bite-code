-- Spec #208 / Ticket #213: post-pickup trip separation.
--
-- Extends report_pickup_issue with the same signature (grants preserved) to
-- cover a batch where exactly one sibling is already collected/out for
-- delivery with pickup proof and the reported parcel is a ready, uncollected
-- sibling. Legacy batch RPCs remain intact until the contract ticket (#216).
--
-- Behavior:
--   * single-order and pre-pickup batch recovery are unchanged
--   * post-pickup separation keeps the collected parcel's rider assignment,
--     out_for_delivery status, pickup proof, pickup-started timestamp, and
--     delivery obligation; only the reported uncollected parcel reverts to
--     preparing/unassigned with pickup_issue_at set, preserving commitment
--     and historical timestamps plus the original food_ready_at
--   * batch membership is cleared for every member so the sequential-delivery
--     guard no longer blocks the collected survivor; the survivor's solo
--     payout/duration/ETA are restored with its frozen peak pay and existing
--     final-stop return-pay rules; the batch row is deleted after clearing
--     memberships (FK RESTRICT)
--   * collected/verified/out-for-delivery/started/uncertain reported parcels,
--     batches with more than one collected parcel, delivered members, or
--     uncertain sibling pickup progress are refused without mutating state
--   * delivered or cancelled order earnings are never rewritten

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
  v_collected_count INTEGER := 0;
  v_active_sibling_count INTEGER := 0;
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

  SELECT COUNT(*)
    INTO v_active_sibling_count
    FROM public.orders o
   WHERE o.batch_id = v_batch_id
     AND o.id <> p_order_id
     AND o.order_status <> 'cancelled';

  SELECT COUNT(*)
    INTO v_collected_count
    FROM public.orders o
   WHERE o.batch_id = v_batch_id
     AND o.id <> p_order_id
     AND o.order_status = 'out_for_delivery'
     AND o.pickup_otp_verified_at IS NOT NULL;

  -- Delivered siblings and out-for-delivery rows without pickup proof are
  -- terminal/invalid shapes: refuse rather than rewrite earnings or status.
  IF EXISTS (
    SELECT 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.order_status <> 'cancelled'
       AND (
         o.order_status = 'delivered'
         OR (o.order_status = 'out_for_delivery' AND o.pickup_otp_verified_at IS NULL)
         OR o.order_status NOT IN ('preparing', 'ready', 'out_for_delivery')
       )
  ) THEN
    RETURN QUERY SELECT false, 'conflict'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Uncertain pickup progress on any non-collected sibling refuses recovery.
  -- A collected out-for-delivery sibling's verified timestamp, started marker
  -- and closed pickup code are expected and not treated as uncertain.
  IF EXISTS (
    SELECT 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.order_status <> 'cancelled'
       AND NOT (o.order_status = 'out_for_delivery' AND o.pickup_otp_verified_at IS NOT NULL)
       AND (
         o.pickup_otp_verified_at IS NOT NULL
         OR o.rider_started_at IS NOT NULL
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

  IF v_collected_count > 1 THEN
    RETURN QUERY SELECT false, 'conflict'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Every active batch member must belong to the reporting rider.
  IF EXISTS (
    SELECT 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.order_status <> 'cancelled'
       AND o.rider_id IS DISTINCT FROM p_rider_id
  ) THEN
    RETURN QUERY SELECT false, 'conflict'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  IF v_collected_count = 1 THEN
    -- Post-pickup separation: the collected sibling must be the only
    -- surviving sibling; only the reported uncollected parcel is released.
    IF v_active_sibling_count <> 1 THEN
      RETURN QUERY SELECT false, 'conflict'::text, NULL::UUID, NULL::UUID, false;
      RETURN;
    END IF;

    SELECT o.id, o.rider_id
      INTO v_survivor_id, v_survivor_rider_id
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.order_status = 'out_for_delivery'
       AND o.pickup_otp_verified_at IS NOT NULL
     ORDER BY o.id
     LIMIT 1;
  ELSE
    -- Pre-pickup separation: keep the available sibling with the rider.
    SELECT o.id, o.rider_id
      INTO v_survivor_id, v_survivor_rider_id
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.order_status <> 'cancelled'
     ORDER BY o.id
     LIMIT 1;
  END IF;

  IF v_survivor_id IS NOT NULL AND v_survivor_rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT false, 'conflict'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;

  -- Membership first (FK is ON DELETE RESTRICT), then restore survivor and
  -- revert the reported parcel. Customer timestamps, prep_deadline,
  -- eta_minutes/duration_seconds on the reported parcel, original
  -- food_ready_at, and frozen rider_peak_pay on both are left untouched.
  -- The collected survivor keeps its rider assignment, out_for_delivery
  -- status, pickup proof, pickup-started timestamp, and delivery obligation.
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
