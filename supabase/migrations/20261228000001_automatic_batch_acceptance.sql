-- Spec #208 / Ticket #211: automatic ready-only batching second-order acceptance.
--
-- Additive only. Legacy batch RPCs (join_batch, join_batch_held_pair,
-- verify_pickup_code, dispatch_pickup_order, dissolve_batch) remain intact
-- until the contract ticket (#216).
--
-- accept_second_order_batch atomically:
--   * locks rider + active/candidate orders + related batch rows
--   * validates rider eligibility, ready/uncollected active and candidate
--     orders, matching non-null restaurant ids, no prior pickup start,
--     no existing batch, active capacity < 2, current-trip decline
--     suppression, stop-order membership, and stale active trip identity
--   * creates the batch row, assigns the candidate, sets batch_index from the
--     chosen stop order, and writes stop-order payouts
--     (stop 1 base + frozen peak; stop 2 base + frozen peak + return pay)
--   * preserves original customer timestamps, ETA/duration fields, and frozen
--     peak pay (never rewrites them to batched values)
--   * returns an explicit accepted/refusal row; leaves both orders untouched on
--     refusal and raises on a lost concurrent state change (transaction
--     rollback, no partial batch or assignment).

CREATE OR REPLACE FUNCTION public.accept_second_order_batch(
  p_rider_id UUID,
  p_active_order_id UUID,
  p_candidate_order_id UUID,
  p_first_order_id UUID,
  p_second_order_id UUID,
  p_active_accepted_at TIMESTAMPTZ,
  p_expected_rider_location_updated_at TIMESTAMPTZ,
  p_first_base_pay NUMERIC,
  p_first_return_pay NUMERIC,
  p_second_base_pay NUMERIC,
  p_second_return_pay NUMERIC,
  p_trip_distance_km NUMERIC DEFAULT NULL
) RETURNS TABLE (
  accepted BOOLEAN,
  batch_id UUID,
  order_ids UUID[],
  stop_order JSONB,
  reason TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_id UUID;
  v_rider RECORD;
  v_active RECORD;
  v_candidate RECORD;
  v_active_count INTEGER;
  v_conflict_batch_ids UUID[];
  v_trip_start TIMESTAMPTZ;
BEGIN
  IF p_rider_id IS NULL
     OR p_active_order_id IS NULL
     OR p_candidate_order_id IS NULL
     OR p_first_order_id IS NULL
     OR p_second_order_id IS NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_request'::text;
    RETURN;
  END IF;

  IF p_active_order_id = p_candidate_order_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_request'::text;
    RETURN;
  END IF;

  IF p_first_order_id = p_second_order_id OR NOT (
    (p_first_order_id = p_active_order_id AND p_second_order_id = p_candidate_order_id)
    OR (p_first_order_id = p_candidate_order_id AND p_second_order_id = p_active_order_id)
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_stop_order'::text;
    RETURN;
  END IF;

  IF p_first_base_pay IS NULL
     OR p_first_return_pay IS NULL
     OR p_second_base_pay IS NULL
     OR p_second_return_pay IS NULL
     OR p_first_base_pay < 0
     OR p_first_return_pay < 0
     OR p_second_base_pay < 0
     OR p_second_return_pay < 0
     OR p_first_return_pay <> 0 THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_payout'::text;
    RETURN;
  END IF;

  -- Lock order: order rows in id order, then any batch rows, then rider row,
  -- then the same per-rider transaction advisory lock used by the active-cap
  -- trigger. This serializes same-rider accepts without deadlocking with
  -- concurrent order updates.
  PERFORM 1
    FROM public.orders o
   WHERE o.id = ANY(ARRAY[p_active_order_id, p_candidate_order_id]::UUID[])
   ORDER BY o.id
   FOR UPDATE;

  SELECT COALESCE(array_agg(b.id ORDER BY b.id), ARRAY[]::UUID[])
    INTO v_conflict_batch_ids
    FROM public.batches b
   WHERE b.id IN (
     SELECT o.batch_id
       FROM public.orders o
      WHERE o.id = ANY(ARRAY[p_active_order_id, p_candidate_order_id]::UUID[])
        AND o.batch_id IS NOT NULL
   );
  IF cardinality(v_conflict_batch_ids) > 0 THEN
    PERFORM 1
      FROM public.batches b
     WHERE b.id = ANY(v_conflict_batch_ids)
     ORDER BY b.id
     FOR UPDATE;
  END IF;

  SELECT r.id, r.phone, r.is_online, r.is_active,
         r.location_updated_at,
         COALESCE(r.outstanding_penalty_debt, 0) AS outstanding_penalty_debt
    INTO v_rider
    FROM public.riders r
   WHERE r.id = p_rider_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'rider_not_found'::text;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_rider_id::text));

  IF v_rider.is_online IS DISTINCT FROM true
     OR v_rider.is_active IS DISTINCT FROM true
     OR COALESCE(v_rider.outstanding_penalty_debt, 0) > 0 THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'rider_ineligible'::text;
    RETURN;
  END IF;

  IF v_rider.location_updated_at IS DISTINCT FROM p_expected_rider_location_updated_at THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_location'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_returns r
     WHERE r.rider_id = p_rider_id
       AND r.status = 'pending'
       AND r.created_at < now() - interval '20 minutes'
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'rider_ineligible'::text;
    RETURN;
  END IF;

  SELECT o.id, o.rider_id, o.order_status, o.restaurant_id, o.batch_id,
         o.pickup_otp_verified_at, o.rider_started_at, o.rider_accepted_at, o.created_at
    INTO v_active
    FROM public.orders o
   WHERE o.id = p_active_order_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'active_not_found'::text;
    RETURN;
  END IF;

  SELECT o.id, o.rider_id, o.order_status, o.restaurant_id, o.batch_id,
         o.pickup_otp_verified_at, o.rider_started_at, o.rapido_booked_at, o.created_at
    INTO v_candidate
    FROM public.orders o
   WHERE o.id = p_candidate_order_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'candidate_not_found'::text;
    RETURN;
  END IF;

  IF v_active.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'active_unavailable'::text;
    RETURN;
  END IF;
  IF v_active.batch_id IS NOT NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text;
    RETURN;
  END IF;
  IF v_active.pickup_otp_verified_at IS NOT NULL
     OR v_active.rider_started_at IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.order_pickup_codes c
        WHERE c.order_id = p_active_order_id AND c.closed_at IS NOT NULL
     ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'pickup_started'::text;
    RETURN;
  END IF;
  IF v_active.order_status <> 'ready' THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_state'::text;
    RETURN;
  END IF;
  IF v_active.rider_accepted_at IS DISTINCT FROM p_active_accepted_at THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_active'::text;
    RETURN;
  END IF;

  IF v_candidate.rider_id IS NOT NULL OR v_candidate.rapido_booked_at IS NOT NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'candidate_unavailable'::text;
    RETURN;
  END IF;
  IF v_candidate.batch_id IS NOT NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text;
    RETURN;
  END IF;
  IF v_candidate.pickup_otp_verified_at IS NOT NULL
     OR v_candidate.rider_started_at IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.order_pickup_codes c
        WHERE c.order_id = p_candidate_order_id AND c.closed_at IS NOT NULL
     ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'pickup_started'::text;
    RETURN;
  END IF;
  IF v_candidate.order_status <> 'ready' THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_state'::text;
    RETURN;
  END IF;

  IF v_active.restaurant_id IS NULL
     OR v_candidate.restaurant_id IS NULL
     OR v_active.restaurant_id <> v_candidate.restaurant_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'restaurant_mismatch'::text;
    RETURN;
  END IF;

  SELECT COUNT(*)
    INTO v_active_count
    FROM public.orders o
   WHERE o.rider_id = p_rider_id
     AND o.order_status NOT IN ('delivered', 'cancelled')
     AND o.id <> p_candidate_order_id;
  IF v_active_count >= 2 THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'capacity'::text;
    RETURN;
  END IF;

  v_trip_start := COALESCE(v_active.rider_accepted_at, v_active.created_at);
  IF v_trip_start IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.rider_offer_rejections rr
     WHERE rr.rider_id = p_rider_id
       AND rr.order_id = p_candidate_order_id
       AND rr.rejected_at >= v_trip_start
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'suppressed'::text;
    RETURN;
  END IF;

  v_batch_id := gen_random_uuid();
  INSERT INTO public.batches
    (id, rider_id, order_ids, stop_order, trip_distance_km, trip_dead_miles, created_by)
  VALUES
    (v_batch_id, p_rider_id,
     ARRAY[p_first_order_id, p_second_order_id],
     to_jsonb(ARRAY[p_first_order_id, p_second_order_id]),
     p_trip_distance_km, 0, 'automatic_batch');

  -- Candidate assignment/payout update first, then active order batch/payout.
  -- Neither update touches customer timestamps, prep_deadline, duration_seconds,
  -- eta_minutes, eta_last_updated, food_ready_at, or each order's frozen
  -- rider_peak_pay.
  IF p_first_order_id = p_candidate_order_id THEN
    UPDATE public.orders o
       SET rider_id = p_rider_id,
           rider_phone = v_rider.phone,
           rider_accepted_at = now(),
           batch_id = v_batch_id,
           batch_index = 1,
           rider_base_pay = p_first_base_pay,
           rider_return_pay = p_first_return_pay,
           rider_earning = p_first_base_pay + p_first_return_pay + COALESCE(o.rider_peak_pay, 0)
     WHERE o.id = p_candidate_order_id
       AND o.rider_id IS NULL
       AND o.order_status = 'ready'
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch: concurrent candidate change' USING ERRCODE = '40001';
    END IF;

    UPDATE public.orders o
       SET batch_id = v_batch_id,
           batch_index = 2,
           rider_phone = v_rider.phone,
           rider_base_pay = p_second_base_pay,
           rider_return_pay = p_second_return_pay,
           rider_earning = p_second_base_pay + p_second_return_pay + COALESCE(o.rider_peak_pay, 0)
     WHERE o.id = p_active_order_id
       AND o.rider_id = p_rider_id
       AND o.order_status = 'ready'
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch: concurrent active change' USING ERRCODE = '40001';
    END IF;
  ELSE
    UPDATE public.orders o
       SET rider_id = p_rider_id,
           rider_phone = v_rider.phone,
           rider_accepted_at = now(),
           batch_id = v_batch_id,
           batch_index = 2,
           rider_base_pay = p_second_base_pay,
           rider_return_pay = p_second_return_pay,
           rider_earning = p_second_base_pay + p_second_return_pay + COALESCE(o.rider_peak_pay, 0)
     WHERE o.id = p_candidate_order_id
       AND o.rider_id IS NULL
       AND o.order_status = 'ready'
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch: concurrent candidate change' USING ERRCODE = '40001';
    END IF;

    UPDATE public.orders o
       SET batch_id = v_batch_id,
           batch_index = 1,
           rider_phone = v_rider.phone,
           rider_base_pay = p_first_base_pay,
           rider_return_pay = p_first_return_pay,
           rider_earning = p_first_base_pay + p_first_return_pay + COALESCE(o.rider_peak_pay, 0)
     WHERE o.id = p_active_order_id
       AND o.rider_id = p_rider_id
       AND o.order_status = 'ready'
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch: concurrent active change' USING ERRCODE = '40001';
    END IF;
  END IF;

  RETURN QUERY SELECT
    true,
    v_batch_id,
    ARRAY[p_first_order_id, p_second_order_id],
    to_jsonb(ARRAY[p_first_order_id, p_second_order_id]),
    'accepted'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.accept_second_order_batch(
  UUID, UUID, UUID, UUID, UUID, TIMESTAMPTZ, TIMESTAMPTZ, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_second_order_batch(
  UUID, UUID, UUID, UUID, UUID, TIMESTAMPTZ, TIMESTAMPTZ, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC
) TO service_role;
