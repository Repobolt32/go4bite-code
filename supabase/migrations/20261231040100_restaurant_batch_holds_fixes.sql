-- Spec #225 workstream A follow-up (tickets #232-#235): idempotent repeat
-- acceptance and locked live-hold guards (order rows locked before reading the
-- hold so pickup/dispatch/pickup-issue/normalization serialize with acceptance).

CREATE OR REPLACE FUNCTION public.accept_second_order_batch_hold(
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
  reason TEXT,
  hold_id UUID,
  hold_expires_at TIMESTAMPTZ,
  hold_outcome TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_id UUID;
  v_hold_id UUID;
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
  v_resto RECORD;
  v_rider_lat DOUBLE PRECISION;
  v_rider_lng DOUBLE PRECISION;
  v_dist DOUBLE PRECISION;
  v_active_snap_row RECORD;
  v_candidate_snap_row RECORD;
  v_existing RECORD;
  v_active_snapshot JSONB;
  v_candidate_snapshot JSONB;
  v_expires_at TIMESTAMPTZ;
  v_outcome TEXT;
  v_active_ready BOOLEAN;
  v_candidate_ready BOOLEAN;
  v_prepare_window INTERVAL := interval '5 minutes';
  v_stale_grace INTERVAL := interval '15 minutes';
BEGIN
  IF p_rider_id IS NULL
     OR p_active_order_id IS NULL
     OR p_candidate_order_id IS NULL
     OR p_first_order_id IS NULL
     OR p_second_order_id IS NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_request'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF p_active_order_id = p_candidate_order_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_request'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF p_first_order_id = p_second_order_id OR NOT (
    (p_first_order_id = p_active_order_id AND p_second_order_id = p_candidate_order_id)
    OR (p_first_order_id = p_candidate_order_id AND p_second_order_id = p_active_order_id)
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_stop_order'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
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
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_payout'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  -- Lock order: orders in id order, batch rows, rider row, settings share lock,
  -- per-rider advisory lock (matches accept_second_order_batch_v2_core).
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
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'rider_not_found'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_rider_id::text));

  IF v_rider.is_online IS DISTINCT FROM true
     OR v_rider.is_active IS DISTINCT FROM true
     OR COALESCE(v_rider.outstanding_penalty_debt, 0) > 0 THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'rider_ineligible'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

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
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_location'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_returns r
     WHERE r.rider_id = p_rider_id
       AND r.status = 'pending'
       AND r.created_at < now() - interval '20 minutes'
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'rider_ineligible'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  -- Resolve any expired hold touching either order before reading state so
  -- acceptance sees the restored post-expiry snapshot.
  PERFORM public.resolve_expired_batch_holds_for_order(p_active_order_id);
  PERFORM public.resolve_expired_batch_holds_for_order(p_candidate_order_id);

  SELECT o.id, o.rider_id, o.order_status, o.restaurant_id, o.batch_id,
         o.pickup_otp_verified_at, o.rider_started_at, o.rider_accepted_at, o.created_at,
         o.distance_km, o.duration_seconds, o.lat, o.lng, o.prep_deadline,
         o.accepted_at, o.eta_minutes, o.rider_earning, o.rider_peak_pay,
         o.rider_phone, o.pickup_issue_at, o.restaurant_arrived_at,
         o.batching_suppressed_at
    INTO v_active
    FROM public.orders o
   WHERE o.id = p_active_order_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'active_not_found'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  SELECT o.id, o.rider_id, o.order_status, o.restaurant_id, o.batch_id,
         o.pickup_otp_verified_at, o.rider_started_at, o.rapido_booked_at, o.created_at,
         o.distance_km, o.duration_seconds, o.lat, o.lng, o.prep_deadline,
         o.accepted_at, o.eta_minutes, o.rider_earning, o.rider_peak_pay,
         o.pickup_issue_at
    INTO v_candidate
    FROM public.orders o
   WHERE o.id = p_candidate_order_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'candidate_not_found'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  -- Idempotent repeat of the same hold acceptance returns the existing hold
  -- and never resets its expiry. After an expired/cancelled hold the caller must
  -- refresh; a succeeded hold stays accepted.
  SELECT h.id, h.batch_id, h.first_order_id, h.second_order_id, h.expires_at, h.outcome
    INTO v_existing
    FROM public.batch_holds h
   WHERE h.rider_id = p_rider_id
     AND h.active_order_id = p_active_order_id
     AND h.candidate_order_id = p_candidate_order_id
   ORDER BY h.created_at DESC
   LIMIT 1
   FOR UPDATE;
  IF FOUND THEN
    IF v_existing.outcome IS NULL AND now() >= v_existing.expires_at THEN
      PERFORM public.resolve_batch_hold_expired_internal(v_existing.id);
      SELECT h.id, h.batch_id, h.first_order_id, h.second_order_id, h.expires_at, h.outcome
        INTO v_existing
        FROM public.batch_holds h
       WHERE h.id = v_existing.id;
    END IF;
    IF v_existing.outcome IS NULL OR v_existing.outcome = 'succeeded' THEN
      RETURN QUERY SELECT
        true,
        v_existing.batch_id,
        ARRAY[v_existing.first_order_id, v_existing.second_order_id],
        to_jsonb(ARRAY[v_existing.first_order_id, v_existing.second_order_id]),
        'accepted'::text,
        v_existing.id,
        v_existing.expires_at,
        v_existing.outcome;
      RETURN;
    END IF;
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_offer'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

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
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_offer'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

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

  IF NOT v_batching_enabled THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'batching_disabled'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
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
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_offer'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF v_active.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'active_unavailable'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF v_active.restaurant_arrived_at IS NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'not_at_restaurant'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF v_active.batching_suppressed_at IS NOT NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'suppressed'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF v_active.pickup_otp_verified_at IS NOT NULL
     OR v_active.rider_started_at IS NOT NULL
     OR v_active.pickup_issue_at IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.order_pickup_codes c
        WHERE c.order_id = p_active_order_id AND c.closed_at IS NOT NULL
     ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'pickup_started'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  v_normalize_active_batch := NULL;
  IF v_active.batch_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.batch_holds h
       WHERE h.batch_id = v_active.batch_id
         AND h.outcome IS NULL
         AND h.expires_at > now()
    ) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
    IF NOT public.normalize_invalid_prepickup_batch(v_active.batch_id, NULL, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
    v_normalize_active_batch := v_active.batch_id;
  END IF;

  IF v_candidate.rider_id IS NOT NULL OR v_candidate.rapido_booked_at IS NOT NULL THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'candidate_unavailable'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF v_candidate.pickup_otp_verified_at IS NOT NULL
     OR v_candidate.rider_started_at IS NOT NULL
     OR v_candidate.pickup_issue_at IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.order_pickup_codes c
        WHERE c.order_id = p_candidate_order_id AND c.closed_at IS NOT NULL
     ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'pickup_started'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  v_normalize_candidate_batch := NULL;
  IF v_candidate.batch_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.batch_holds h
       WHERE h.batch_id = v_candidate.batch_id
         AND h.outcome IS NULL
         AND h.expires_at > now()
    ) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
    IF NOT public.normalize_invalid_prepickup_batch(v_candidate.batch_id, NULL, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
    v_normalize_candidate_batch := v_candidate.batch_id;
  END IF;

  IF v_active.restaurant_id IS NULL
     OR v_candidate.restaurant_id IS NULL
     OR v_active.restaurant_id <> v_candidate.restaurant_id THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'restaurant_mismatch'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  -- Hold readiness windows by database clock: ready, or preparing within the
  -- last five minutes of its own estimate. Overdue, too-early, or missing
  -- estimates are refused; ready parcels still obey the 15-minute stale rule.
  v_active_ready := v_active.order_status = 'ready';
  v_candidate_ready := v_candidate.order_status = 'ready';

  IF NOT (
    v_active_ready
    OR (
      v_active.order_status = 'preparing'
      AND v_active.prep_deadline IS NOT NULL
      AND now() >= v_active.prep_deadline - v_prepare_window
      AND now() <= v_active.prep_deadline
    )
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_state'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF NOT (
    v_candidate_ready
    OR (
      v_candidate.order_status = 'preparing'
      AND v_candidate.prep_deadline IS NOT NULL
      AND now() >= v_candidate.prep_deadline - v_prepare_window
      AND now() <= v_candidate.prep_deadline
    )
  ) THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'invalid_state'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  IF (v_active.prep_deadline IS NOT NULL AND now() > v_active.prep_deadline + v_stale_grace)
     OR (v_active.prep_deadline IS NULL AND v_active.created_at IS NOT NULL AND now() > v_active.created_at + interval '45 minutes')
     OR (v_candidate.prep_deadline IS NOT NULL AND now() > v_candidate.prep_deadline + v_stale_grace)
     OR (v_candidate.prep_deadline IS NULL AND v_candidate.created_at IS NOT NULL AND now() > v_candidate.created_at + interval '45 minutes') THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_order'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  -- Arrival is re-checked at acceptance: rider still fresh and within 200m.
  SELECT * INTO v_resto FROM public.batch_hold_restaurant_coords();
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_location'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;
  v_rider_lat := (v_rider.current_location ->> 'lat')::DOUBLE PRECISION;
  v_rider_lng := (v_rider.current_location ->> 'lng')::DOUBLE PRECISION;
  v_dist := public.batch_hold_distance_km(v_rider_lat, v_rider_lng, v_resto.lat, v_resto.lng);
  IF v_dist IS NULL OR v_dist > 0.2 THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'stale_location'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
    RETURN;
  END IF;

  SELECT COUNT(*)
    INTO v_active_count
    FROM public.orders o
   WHERE o.rider_id = p_rider_id
     AND o.order_status NOT IN ('delivered', 'cancelled')
     AND o.id <> p_candidate_order_id;
  IF v_active_count >= 2 THEN
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'capacity'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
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
    RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'suppressed'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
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
        COALESCE(v_norm.reason, 'conflict'::text), NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
    IF NOT COALESCE(v_norm.normalized, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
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
        COALESCE(v_norm.reason, 'conflict'::text), NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
    IF NOT COALESCE(v_norm.normalized, false) THEN
      RETURN QUERY SELECT false, NULL::UUID, NULL::UUID[], '[]'::jsonb, 'already_batched'::text, NULL::UUID, NULL::TIMESTAMPTZ, NULL::TEXT;
      RETURN;
    END IF;
  END IF;

  -- Snapshot pre-hold state after legacy normalization (batch fields now null)
  -- and before pair pricing writes.
  SELECT o.rider_id, o.rider_phone, o.rider_accepted_at, o.batch_id, o.batch_index,
         o.rider_earning, o.rider_base_pay, o.rider_return_pay, o.rider_peak_pay
    INTO v_active_snap_row
    FROM public.orders o
   WHERE o.id = p_active_order_id;

  SELECT o.rider_id, o.rider_phone, o.rider_accepted_at, o.batch_id, o.batch_index,
         o.rider_earning, o.rider_base_pay, o.rider_return_pay, o.rider_peak_pay
    INTO v_candidate_snap_row
    FROM public.orders o
   WHERE o.id = p_candidate_order_id;

  v_active_snapshot := jsonb_build_object(
    'rider_id', v_active_snap_row.rider_id,
    'rider_phone', v_active_snap_row.rider_phone,
    'rider_accepted_at', v_active_snap_row.rider_accepted_at,
    'batch_id', v_active_snap_row.batch_id,
    'batch_index', v_active_snap_row.batch_index,
    'rider_earning', v_active_snap_row.rider_earning,
    'rider_base_pay', v_active_snap_row.rider_base_pay,
    'rider_return_pay', v_active_snap_row.rider_return_pay,
    'rider_peak_pay', v_active_snap_row.rider_peak_pay
  );
  v_candidate_snapshot := jsonb_build_object(
    'rider_id', v_candidate_snap_row.rider_id,
    'rider_phone', v_candidate_snap_row.rider_phone,
    'rider_accepted_at', v_candidate_snap_row.rider_accepted_at,
    'batch_id', v_candidate_snap_row.batch_id,
    'batch_index', v_candidate_snap_row.batch_index,
    'rider_earning', v_candidate_snap_row.rider_earning,
    'rider_base_pay', v_candidate_snap_row.rider_base_pay,
    'rider_return_pay', v_candidate_snap_row.rider_return_pay,
    'rider_peak_pay', v_candidate_snap_row.rider_peak_pay
  );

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
       AND o.order_status = p_expected_candidate_status
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch_hold: concurrent candidate change' USING ERRCODE = '40001';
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
       AND o.order_status = p_expected_active_status
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch_hold: concurrent active change' USING ERRCODE = '40001';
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
       AND o.order_status = p_expected_candidate_status
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch_hold: concurrent candidate change' USING ERRCODE = '40001';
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
       AND o.order_status = p_expected_active_status
       AND o.batch_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'accept_second_order_batch_hold: concurrent active change' USING ERRCODE = '40001';
    END IF;
  END IF;

  v_expires_at := now() + v_prepare_window;
  IF v_active_ready AND v_candidate_ready THEN
    v_outcome := 'succeeded';
  ELSE
    v_outcome := NULL;
  END IF;

  INSERT INTO public.batch_holds (
    batch_id, rider_id, active_order_id, candidate_order_id,
    first_order_id, second_order_id, started_at, expires_at,
    resolved_at, outcome, active_snapshot, candidate_snapshot
  ) VALUES (
    v_batch_id, p_rider_id, p_active_order_id, p_candidate_order_id,
    p_first_order_id, p_second_order_id, now(), v_expires_at,
    CASE WHEN v_outcome = 'succeeded' THEN now() ELSE NULL END,
    v_outcome, v_active_snapshot, v_candidate_snapshot
  )
  RETURNING id INTO v_hold_id;

  RETURN QUERY SELECT
    true,
    v_batch_id,
    ARRAY[p_first_order_id, p_second_order_id],
    to_jsonb(ARRAY[p_first_order_id, p_second_order_id]),
    'accepted'::text,
    v_hold_id,
    v_expires_at,
    v_outcome;
END;
$$;

REVOKE ALL ON FUNCTION public.accept_second_order_batch_hold(
  UUID, UUID, UUID, UUID, UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  UUID, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, NUMERIC,
  NUMERIC, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, NUMERIC, NUMERIC,
  DOUBLE PRECISION, DOUBLE PRECISION, TIMESTAMPTZ, NUMERIC, NUMERIC,
  BOOLEAN, INTEGER, BOOLEAN, TEXT, TEXT, INTEGER, NUMERIC, JSONB, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_second_order_batch_hold(
  UUID, UUID, UUID, UUID, UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  UUID, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, NUMERIC,
  NUMERIC, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, NUMERIC, NUMERIC,
  DOUBLE PRECISION, DOUBLE PRECISION, TIMESTAMPTZ, NUMERIC, NUMERIC,
  BOOLEAN, INTEGER, BOOLEAN, TEXT, TEXT, INTEGER, NUMERIC, JSONB, JSONB
) TO service_role;


-- Ticket #233: live-hold guards on pickup, owner dispatch, pickup issue, and
-- invalid-batch classification (live holds are valid pairs, never normalized
-- or recomputed at current rates).


CREATE OR REPLACE FUNCTION public.verify_order_pickup_code_v2(
  p_order_id UUID,
  p_rider_id UUID,
  p_solo_metrics JSONB DEFAULT NULL
) RETURNS TABLE (order_id UUID, dispatched BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_id UUID;
BEGIN
  PERFORM 1 FROM public.orders o WHERE o.id = p_order_id FOR UPDATE;
  PERFORM public.resolve_expired_batch_holds_for_order(p_order_id);
  SELECT o.batch_id INTO v_batch_id FROM public.orders o WHERE o.id = p_order_id;
  IF v_batch_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.batch_holds h
     WHERE h.batch_id = v_batch_id AND h.outcome IS NULL AND h.expires_at > now()
  ) THEN
    RETURN QUERY SELECT p_order_id, false, 'hold_active'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM public.verify_order_pickup_code_v2_base(p_order_id, p_rider_id, p_solo_metrics);
END;
$$;

REVOKE ALL ON FUNCTION public.verify_order_pickup_code_v2(UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_order_pickup_code_v2(UUID, UUID, JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.verify_order_pickup_code_v2_base(UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.dispatch_order_pickup_v2(
  p_order_id UUID,
  p_dispatched_by TEXT DEFAULT 'owner',
  p_solo_metrics JSONB DEFAULT NULL
) RETURNS TABLE (order_id UUID, dispatched BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_id UUID;
BEGIN
  PERFORM 1 FROM public.orders o WHERE o.id = p_order_id FOR UPDATE;
  PERFORM public.resolve_expired_batch_holds_for_order(p_order_id);
  SELECT o.batch_id INTO v_batch_id FROM public.orders o WHERE o.id = p_order_id;
  IF v_batch_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.batch_holds h
     WHERE h.batch_id = v_batch_id AND h.outcome IS NULL AND h.expires_at > now()
  ) THEN
    RETURN QUERY SELECT p_order_id, false, 'hold_active'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM public.dispatch_order_pickup_v2_base(p_order_id, p_dispatched_by, p_solo_metrics);
END;
$$;

REVOKE ALL ON FUNCTION public.dispatch_order_pickup_v2(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_order_pickup_v2(UUID, TEXT, JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.dispatch_order_pickup_v2_base(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.report_pickup_issue_v2(
  p_order_id UUID,
  p_rider_id UUID,
  p_survivor_earning NUMERIC DEFAULT NULL,
  p_survivor_base_pay NUMERIC DEFAULT NULL,
  p_survivor_return_pay NUMERIC DEFAULT NULL,
  p_survivor_duration_seconds INTEGER DEFAULT NULL,
  p_survivor_eta_minutes INTEGER DEFAULT NULL,
  p_expected_survivor_id UUID DEFAULT NULL,
  p_expected_survivor_status TEXT DEFAULT NULL,
  p_expected_survivor_distance_km NUMERIC DEFAULT NULL,
  p_expected_survivor_duration_seconds INTEGER DEFAULT NULL,
  p_expected_survivor_lat DOUBLE PRECISION DEFAULT NULL,
  p_expected_survivor_lng DOUBLE PRECISION DEFAULT NULL,
  p_expected_survivor_prep_deadline TIMESTAMPTZ DEFAULT NULL,
  p_expected_survivor_eta_minutes INTEGER DEFAULT NULL,
  p_expected_survivor_rider_earning NUMERIC DEFAULT NULL,
  p_expected_survivor_rider_base_pay NUMERIC DEFAULT NULL,
  p_expected_survivor_rider_return_pay NUMERIC DEFAULT NULL,
  p_expected_survivor_rider_peak_pay NUMERIC DEFAULT NULL,
  p_expected_base_flat_up_to_2_km NUMERIC DEFAULT NULL,
  p_expected_base_per_km_above_2 NUMERIC DEFAULT NULL,
  p_expected_return_pay_enabled BOOLEAN DEFAULT NULL,
  p_expected_return_pay_per_km INTEGER DEFAULT NULL,
  p_expected_peak_pay_enabled BOOLEAN DEFAULT NULL,
  p_expected_peak_pay_start TEXT DEFAULT NULL,
  p_expected_peak_pay_end TEXT DEFAULT NULL,
  p_expected_peak_pay_amount INTEGER DEFAULT NULL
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
  v_batch_id UUID;
BEGIN
  PERFORM 1 FROM public.orders o WHERE o.id = p_order_id FOR UPDATE;
  PERFORM public.resolve_expired_batch_holds_for_order(p_order_id);
  SELECT o.batch_id INTO v_batch_id FROM public.orders o WHERE o.id = p_order_id;
  IF v_batch_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.batch_holds h
     WHERE h.batch_id = v_batch_id AND h.outcome IS NULL AND h.expires_at > now()
  ) THEN
    RETURN QUERY SELECT false, 'hold_active'::text, NULL::UUID, NULL::UUID, false;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM public.report_pickup_issue_v2_base(
    p_order_id, p_rider_id, p_survivor_earning, p_survivor_base_pay,
    p_survivor_return_pay, p_survivor_duration_seconds, p_survivor_eta_minutes,
    p_expected_survivor_id, p_expected_survivor_status,
    p_expected_survivor_distance_km, p_expected_survivor_duration_seconds,
    p_expected_survivor_lat, p_expected_survivor_lng,
    p_expected_survivor_prep_deadline, p_expected_survivor_eta_minutes,
    p_expected_survivor_rider_earning, p_expected_survivor_rider_base_pay,
    p_expected_survivor_rider_return_pay, p_expected_survivor_rider_peak_pay,
    p_expected_base_flat_up_to_2_km, p_expected_base_per_km_above_2,
    p_expected_return_pay_enabled, p_expected_return_pay_per_km,
    p_expected_peak_pay_enabled, p_expected_peak_pay_start,
    p_expected_peak_pay_end, p_expected_peak_pay_amount
  );
END;
$$;

REVOKE ALL ON FUNCTION public.report_pickup_issue_v2(
  UUID, UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER,
  UUID, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, INTEGER, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  NUMERIC, NUMERIC, BOOLEAN, INTEGER, BOOLEAN, TEXT, TEXT, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.report_pickup_issue_v2(
  UUID, UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER,
  UUID, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, INTEGER, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  NUMERIC, NUMERIC, BOOLEAN, INTEGER, BOOLEAN, TEXT, TEXT, INTEGER
) TO service_role;
REVOKE ALL ON FUNCTION public.report_pickup_issue_v2_base(
  UUID, UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER,
  UUID, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, INTEGER, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  NUMERIC, NUMERIC, BOOLEAN, INTEGER, BOOLEAN, TEXT, TEXT, INTEGER
) FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.normalize_invalid_prepickup_batch_v2(
  p_batch_id UUID,
  p_metrics JSONB DEFAULT NULL,
  p_apply BOOLEAN DEFAULT true
) RETURNS TABLE (ok BOOLEAN, normalized BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_batch_id IS NOT NULL THEN
    PERFORM 1 FROM public.orders o WHERE o.batch_id = p_batch_id ORDER BY o.id FOR UPDATE;
    PERFORM public.resolve_expired_batch_holds_for_batch(p_batch_id);
    IF EXISTS (
      SELECT 1 FROM public.batch_holds h
       WHERE h.batch_id = p_batch_id AND h.outcome IS NULL AND h.expires_at > now()
    ) THEN
      RETURN QUERY SELECT true, false, 'live_hold'::text;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM public.normalize_invalid_prepickup_batch_v2_base(p_batch_id, p_metrics, p_apply);
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_invalid_prepickup_batch_v2(UUID, JSONB, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_invalid_prepickup_batch_v2(UUID, JSONB, BOOLEAN) TO service_role;
REVOKE ALL ON FUNCTION public.normalize_invalid_prepickup_batch_v2_base(UUID, JSONB, BOOLEAN)
  FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.normalize_invalid_prepickup_batch(
  p_batch_id UUID,
  p_solo_metrics JSONB DEFAULT NULL,
  p_apply BOOLEAN DEFAULT true
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_batch_id IS NULL THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.batch_id = p_batch_id ORDER BY o.id FOR UPDATE;
  PERFORM public.resolve_expired_batch_holds_for_batch(p_batch_id);
  IF EXISTS (
    SELECT 1 FROM public.batch_holds h
     WHERE h.batch_id = p_batch_id AND h.outcome IS NULL AND h.expires_at > now()
  ) THEN
    RETURN false;
  END IF;
  RETURN public.normalize_invalid_prepickup_batch_base(p_batch_id, p_solo_metrics, p_apply);
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_invalid_prepickup_batch(UUID, JSONB, BOOLEAN)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.normalize_invalid_prepickup_batch(UUID, JSONB, BOOLEAN) TO service_role;
REVOKE ALL ON FUNCTION public.normalize_invalid_prepickup_batch_base(UUID, JSONB, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
