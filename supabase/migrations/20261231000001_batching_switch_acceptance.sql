-- Spec #226 / Ticket #228: second-order acceptance honours Automatic batching.
-- Additive. Re-defines accept_second_order_batch_v2_core, the shared body that
-- backs both accept_second_order_batch_v2 (normal path) and
-- accept_second_order_batch_v3 (legacy/invalid batch path). Both therefore
-- read batching_enabled under the existing app_settings FOR SHARE lock and
-- refuse with 'batching_disabled' before any batch, normalization, assignment,
-- or order write. Missing settings row or null flag is treated as enabled.

CREATE OR REPLACE FUNCTION public.accept_second_order_batch_v2_core(

  p_rider_id UUID,
  p_active_order_id UUID,
  p_candidate_order_id UUID,
  p_first_order_id UUID,
  p_second_order_id UUID,
  p_first_base_pay NUMERIC,
  p_first_return_pay NUMERIC,
  p_second_base_pay NUMERIC,
  p_second_return_pay NUMERIC,
  p_expected_restaurant_id UUID,
  p_expected_active_status TEXT,
  p_expected_active_distance_km NUMERIC,
  p_expected_active_duration_seconds INTEGER,
  p_expected_active_lat DOUBLE PRECISION,
  p_expected_active_lng DOUBLE PRECISION,
  p_expected_active_prep_deadline TIMESTAMPTZ,
  p_expected_active_accepted_at TIMESTAMPTZ,
  p_expected_active_rider_accepted_at TIMESTAMPTZ,
  p_expected_active_created_at TIMESTAMPTZ,
  p_expected_active_eta_minutes INTEGER,
  p_expected_active_rider_earning NUMERIC,
  p_expected_active_rider_peak_pay NUMERIC,
  p_expected_candidate_status TEXT,
  p_expected_candidate_distance_km NUMERIC,
  p_expected_candidate_duration_seconds INTEGER,
  p_expected_candidate_lat DOUBLE PRECISION,
  p_expected_candidate_lng DOUBLE PRECISION,
  p_expected_candidate_prep_deadline TIMESTAMPTZ,
  p_expected_candidate_accepted_at TIMESTAMPTZ,
  p_expected_candidate_created_at TIMESTAMPTZ,
  p_expected_candidate_eta_minutes INTEGER,
  p_expected_candidate_rider_earning NUMERIC,
  p_expected_candidate_rider_peak_pay NUMERIC,
  p_expected_rider_location_lat DOUBLE PRECISION,
  p_expected_rider_location_lng DOUBLE PRECISION,
  p_expected_rider_location_updated_at TIMESTAMPTZ,
  p_expected_base_flat_up_to_2_km NUMERIC,
  p_expected_base_per_km_above_2 NUMERIC,
  p_expected_return_pay_enabled BOOLEAN,
  p_expected_return_pay_per_km INTEGER,
  p_expected_peak_pay_enabled BOOLEAN,
  p_expected_peak_pay_start TEXT,
  p_expected_peak_pay_end TEXT,
  p_expected_peak_pay_amount INTEGER,
  p_trip_distance_km NUMERIC DEFAULT NULL,
  p_active_solo_metrics JSONB DEFAULT NULL,
  p_candidate_solo_metrics JSONB DEFAULT NULL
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
  v_seed_batch_ids UUID[];
  v_normalize_active_batch UUID;
  v_normalize_candidate_batch UUID;
  v_trip_start TIMESTAMPTZ;
  v_base_flat NUMERIC;
  v_base_per_km NUMERIC;
  v_return_pay_enabled BOOLEAN;
  v_return_pay_per_km INTEGER;
  v_peak_pay_enabled BOOLEAN;
  v_peak_pay_start TEXT;
  v_peak_pay_end TEXT;
  v_peak_pay_amount INTEGER;
  v_batching_enabled BOOLEAN;
  v_norm RECORD;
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
  -- then app_settings row (shared) and the per-rider advisory lock used by the
  -- active-cap trigger.
  -- Lock the active/candidate orders and every member of any batch they
  -- currently reference, in deterministic order, before batch rows.
  SELECT COALESCE(array_agg(DISTINCT o.batch_id), ARRAY[]::UUID[])
    INTO v_seed_batch_ids
    FROM public.orders o
   WHERE o.id = ANY(ARRAY[p_active_order_id, p_candidate_order_id]::UUID[])
     AND o.batch_id IS NOT NULL;

  PERFORM 1
    FROM public.orders o
   WHERE o.id = ANY(ARRAY[p_active_order_id, p_candidate_order_id]::UUID[])
      OR (cardinality(v_seed_batch_ids) > 0 AND o.batch_id = ANY(v_seed_batch_ids))
   ORDER BY o.id
   FOR UPDATE;

  -- Membership may have changed while we waited for locks; lock all members
  -- of the batches the orders now reference too.
  SELECT COALESCE(array_agg(DISTINCT o.batch_id), ARRAY[]::UUID[])
    INTO v_seed_batch_ids
    FROM public.orders o
   WHERE o.id = ANY(ARRAY[p_active_order_id, p_candidate_order_id]::UUID[])
     AND o.batch_id IS NOT NULL;

  IF cardinality(v_seed_batch_ids) > 0 THEN
    PERFORM 1
      FROM public.orders o
     WHERE o.batch_id = ANY(v_seed_batch_ids)
     ORDER BY o.id
     FOR UPDATE;
  END IF;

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
         r.current_location, r.location_updated_at,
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

  -- DB-side location check: still the quoted snapshot, not in the future, and
  -- no older than 60 seconds on the database clock.
  IF v_rider.location_updated_at IS NULL
     OR p_expected_rider_location_updated_at IS NULL
     OR v_rider.location_updated_at IS DISTINCT FROM p_expected_rider_location_updated_at
     OR v_rider.location_updated_at > now()
     OR v_rider.location_updated_at < now() - interval '60 seconds'
     OR v_rider.current_location IS NULL
     OR jsonb_typeof(v_rider.current_location) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_rider.current_location -> 'lat') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_rider.current_location -> 'lng') IS DISTINCT FROM 'number'
     OR p_expected_rider_location_lat IS NULL
     OR p_expected_rider_location_lng IS NULL
     OR abs((v_rider.current_location ->> 'lat')::double precision
        - p_expected_rider_location_lat) > 1e-7
     OR abs((v_rider.current_location ->> 'lng')::double precision
        - p_expected_rider_location_lng) > 1e-7 THEN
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
         o.pickup_otp_verified_at, o.rider_started_at, o.rider_accepted_at, o.created_at,
         o.distance_km, o.duration_seconds, o.lat, o.lng, o.prep_deadline,
         o.accepted_at, o.eta_minutes, o.rider_earning, o.rider_peak_pay
    INTO v_active
    FROM public.orders o
   WHERE o.id = p_active_order_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'active_not_found'::text;
    RETURN;
  END IF;

  SELECT o.id, o.rider_id, o.order_status, o.restaurant_id, o.batch_id,
         o.pickup_otp_verified_at, o.rider_started_at, o.rapido_booked_at, o.created_at,
         o.distance_km, o.duration_seconds, o.lat, o.lng, o.prep_deadline,
         o.accepted_at, o.eta_minutes, o.rider_earning, o.rider_peak_pay
    INTO v_candidate
    FROM public.orders o
   WHERE o.id = p_candidate_order_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'candidate_not_found'::text;
    RETURN;
  END IF;

  -- Snapshot validation under lock: any route/deadline/peak/timestamp/status
  -- change since the quote or pre-RPC recompute refuses the stale offer.
  IF p_expected_restaurant_id IS NULL
     OR v_active.restaurant_id IS DISTINCT FROM p_expected_restaurant_id
     OR v_candidate.restaurant_id IS DISTINCT FROM p_expected_restaurant_id
     OR v_active.order_status IS DISTINCT FROM p_expected_active_status
     OR v_candidate.order_status IS DISTINCT FROM p_expected_candidate_status
     OR v_active.distance_km IS DISTINCT FROM p_expected_active_distance_km
     OR v_candidate.distance_km IS DISTINCT FROM p_expected_candidate_distance_km
     OR v_active.duration_seconds IS DISTINCT FROM p_expected_active_duration_seconds
     OR v_candidate.duration_seconds IS DISTINCT FROM p_expected_candidate_duration_seconds
     OR (v_active.lat IS NULL) IS DISTINCT FROM (p_expected_active_lat IS NULL)
     OR (v_candidate.lat IS NULL) IS DISTINCT FROM (p_expected_candidate_lat IS NULL)
     OR (v_active.lng IS NULL) IS DISTINCT FROM (p_expected_active_lng IS NULL)
     OR (v_candidate.lng IS NULL) IS DISTINCT FROM (p_expected_candidate_lng IS NULL)
     OR (v_active.lat IS NOT NULL AND abs(v_active.lat - p_expected_active_lat) > 1e-7)
     OR (v_candidate.lat IS NOT NULL AND abs(v_candidate.lat - p_expected_candidate_lat) > 1e-7)
     OR (v_active.lng IS NOT NULL AND abs(v_active.lng - p_expected_active_lng) > 1e-7)
     OR (v_candidate.lng IS NOT NULL AND abs(v_candidate.lng - p_expected_candidate_lng) > 1e-7)
     OR v_active.prep_deadline IS DISTINCT FROM p_expected_active_prep_deadline
     OR v_candidate.prep_deadline IS DISTINCT FROM p_expected_candidate_prep_deadline
     OR v_active.accepted_at IS DISTINCT FROM p_expected_active_accepted_at
     OR v_candidate.accepted_at IS DISTINCT FROM p_expected_candidate_accepted_at
     OR v_active.rider_accepted_at IS DISTINCT FROM p_expected_active_rider_accepted_at
     OR v_active.created_at IS DISTINCT FROM p_expected_active_created_at
     OR v_candidate.created_at IS DISTINCT FROM p_expected_candidate_created_at
     OR v_active.eta_minutes IS DISTINCT FROM p_expected_active_eta_minutes
     OR v_candidate.eta_minutes IS DISTINCT FROM p_expected_candidate_eta_minutes
     OR v_active.rider_earning IS DISTINCT FROM p_expected_active_rider_earning
     OR v_candidate.rider_earning IS DISTINCT FROM p_expected_candidate_rider_earning
     OR v_active.rider_peak_pay IS DISTINCT FROM p_expected_active_rider_peak_pay
     OR v_candidate.rider_peak_pay IS DISTINCT FROM p_expected_candidate_rider_peak_pay THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_offer'::text;
    RETURN;
  END IF;

  -- Payout settings snapshot under shared lock.
  v_base_flat := 20;
  v_base_per_km := 12;
  v_return_pay_enabled := false;
  v_return_pay_per_km := 3;
  v_peak_pay_enabled := false;
  v_peak_pay_start := NULL;
  v_peak_pay_end := NULL;
  v_peak_pay_amount := 0;
  v_batching_enabled := true;

  SELECT COALESCE(a.rider_base_flat_upto_2_km, 20),
         COALESCE(a.rider_base_per_km_above_2, 12),
         COALESCE(a.return_pay_enabled, false),
         COALESCE(a.return_pay_per_km, 3),
         COALESCE(a.peak_pay_enabled, false),
         NULLIF(btrim(a.peak_pay_start), ''),
         NULLIF(btrim(a.peak_pay_end), ''),
         COALESCE(a.peak_pay_amount, 0),
         COALESCE(a.batching_enabled, true)
    INTO v_base_flat, v_base_per_km, v_return_pay_enabled, v_return_pay_per_km,
         v_peak_pay_enabled, v_peak_pay_start, v_peak_pay_end, v_peak_pay_amount,
         v_batching_enabled
    FROM public.app_settings a
   WHERE a.id = 'global'
   FOR SHARE;

  IF NOT FOUND THEN
    v_base_flat := 20;
    v_base_per_km := 12;
    v_return_pay_enabled := false;
    v_return_pay_per_km := 3;
    v_peak_pay_enabled := false;
    v_peak_pay_start := NULL;
    v_peak_pay_end := NULL;
    v_peak_pay_amount := 0;
    v_batching_enabled := true;
  END IF;

  -- Spec #226: the owner switch is read under the same settings-row share
  -- lock. A switch-off save either commits before this read (refusal below,
  -- before any batch/normalization/order write) or waits for this transaction
  -- (accepted batch stands). Missing row or null flag means enabled.
  IF NOT v_batching_enabled THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'batching_disabled'::text;
    RETURN;
  END IF;

  IF p_expected_base_flat_up_to_2_km IS NULL
     OR p_expected_base_per_km_above_2 IS NULL
     OR p_expected_return_pay_enabled IS NULL
     OR p_expected_return_pay_per_km IS NULL
     OR p_expected_peak_pay_enabled IS NULL
     OR p_expected_peak_pay_amount IS NULL
     OR v_base_flat IS DISTINCT FROM p_expected_base_flat_up_to_2_km
     OR v_base_per_km IS DISTINCT FROM p_expected_base_per_km_above_2
     OR v_return_pay_enabled IS DISTINCT FROM p_expected_return_pay_enabled
     OR v_return_pay_per_km IS DISTINCT FROM p_expected_return_pay_per_km
     OR v_peak_pay_enabled IS DISTINCT FROM p_expected_peak_pay_enabled
     OR v_peak_pay_start IS DISTINCT FROM p_expected_peak_pay_start
     OR v_peak_pay_end IS DISTINCT FROM p_expected_peak_pay_end
     OR v_peak_pay_amount IS DISTINCT FROM p_expected_peak_pay_amount THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_offer'::text;
    RETURN;
  END IF;

  IF v_active.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'active_unavailable'::text;
    RETURN;
  END IF;
  v_normalize_active_batch := NULL;
  IF v_active.batch_id IS NOT NULL THEN
    IF NOT public.normalize_invalid_prepickup_batch(v_active.batch_id, NULL, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text;
      RETURN;
    END IF;
    v_normalize_active_batch := v_active.batch_id;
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

  IF v_candidate.rider_id IS NOT NULL OR v_candidate.rapido_booked_at IS NOT NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'candidate_unavailable'::text;
    RETURN;
  END IF;
  v_normalize_candidate_batch := NULL;
  IF v_candidate.batch_id IS NOT NULL THEN
    IF NOT public.normalize_invalid_prepickup_batch(v_candidate.batch_id, NULL, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text;
      RETURN;
    END IF;
    v_normalize_candidate_batch := v_candidate.batch_id;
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

  IF v_normalize_active_batch IS NOT NULL THEN
    SELECT *
      INTO v_norm
      FROM public.normalize_invalid_prepickup_batch_v2(
        v_normalize_active_batch, p_active_solo_metrics, true
      );
    IF NOT COALESCE(v_norm.ok, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb,
        COALESCE(v_norm.reason, 'conflict'::text);
      RETURN;
    END IF;
    IF NOT COALESCE(v_norm.normalized, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'conflict'::text;
      RETURN;
    END IF;
  END IF;
  IF v_normalize_candidate_batch IS NOT NULL
     AND v_normalize_candidate_batch IS DISTINCT FROM v_normalize_active_batch THEN
    SELECT *
      INTO v_norm
      FROM public.normalize_invalid_prepickup_batch_v2(
        v_normalize_candidate_batch, p_candidate_solo_metrics, true
      );
    IF NOT COALESCE(v_norm.ok, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb,
        COALESCE(v_norm.reason, 'conflict'::text);
      RETURN;
    END IF;
    IF NOT COALESCE(v_norm.normalized, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'conflict'::text;
      RETURN;
    END IF;
  END IF;

  v_batch_id := gen_random_uuid();
  INSERT INTO public.batches
    (id, rider_id, order_ids, stop_order, trip_distance_km, trip_dead_miles, created_by)
  VALUES
    (v_batch_id, p_rider_id,
     ARRAY[p_first_order_id, p_second_order_id],
     to_jsonb(ARRAY[p_first_order_id, p_second_order_id]),
     p_trip_distance_km, 0, 'automatic_batch');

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
      RAISE EXCEPTION 'accept_second_order_batch_v2: concurrent candidate change' USING ERRCODE = '40001';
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
      RAISE EXCEPTION 'accept_second_order_batch_v2: concurrent active change' USING ERRCODE = '40001';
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
      RAISE EXCEPTION 'accept_second_order_batch_v2: concurrent candidate change' USING ERRCODE = '40001';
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
      RAISE EXCEPTION 'accept_second_order_batch_v2: concurrent active change' USING ERRCODE = '40001';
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

REVOKE ALL ON FUNCTION public.accept_second_order_batch_v2_core(

  p_rider_id UUID,
  p_active_order_id UUID,
  p_candidate_order_id UUID,
  p_first_order_id UUID,
  p_second_order_id UUID,
  p_first_base_pay NUMERIC,
  p_first_return_pay NUMERIC,
  p_second_base_pay NUMERIC,
  p_second_return_pay NUMERIC,
  p_expected_restaurant_id UUID,
  p_expected_active_status TEXT,
  p_expected_active_distance_km NUMERIC,
  p_expected_active_duration_seconds INTEGER,
  p_expected_active_lat DOUBLE PRECISION,
  p_expected_active_lng DOUBLE PRECISION,
  p_expected_active_prep_deadline TIMESTAMPTZ,
  p_expected_active_accepted_at TIMESTAMPTZ,
  p_expected_active_rider_accepted_at TIMESTAMPTZ,
  p_expected_active_created_at TIMESTAMPTZ,
  p_expected_active_eta_minutes INTEGER,
  p_expected_active_rider_earning NUMERIC,
  p_expected_active_rider_peak_pay NUMERIC,
  p_expected_candidate_status TEXT,
  p_expected_candidate_distance_km NUMERIC,
  p_expected_candidate_duration_seconds INTEGER,
  p_expected_candidate_lat DOUBLE PRECISION,
  p_expected_candidate_lng DOUBLE PRECISION,
  p_expected_candidate_prep_deadline TIMESTAMPTZ,
  p_expected_candidate_accepted_at TIMESTAMPTZ,
  p_expected_candidate_created_at TIMESTAMPTZ,
  p_expected_candidate_eta_minutes INTEGER,
  p_expected_candidate_rider_earning NUMERIC,
  p_expected_candidate_rider_peak_pay NUMERIC,
  p_expected_rider_location_lat DOUBLE PRECISION,
  p_expected_rider_location_lng DOUBLE PRECISION,
  p_expected_rider_location_updated_at TIMESTAMPTZ,
  p_expected_base_flat_up_to_2_km NUMERIC,
  p_expected_base_per_km_above_2 NUMERIC,
  p_expected_return_pay_enabled BOOLEAN,
  p_expected_return_pay_per_km INTEGER,
  p_expected_peak_pay_enabled BOOLEAN,
  p_expected_peak_pay_start TEXT,
  p_expected_peak_pay_end TEXT,
  p_expected_peak_pay_amount INTEGER,
  p_trip_distance_km NUMERIC,
  p_active_solo_metrics JSONB,
  p_candidate_solo_metrics JSONB
) FROM PUBLIC, anon, authenticated, service_role;

