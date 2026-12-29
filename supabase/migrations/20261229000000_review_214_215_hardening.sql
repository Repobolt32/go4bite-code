-- Spec #208 review hardening for tickets #214/#215: survivor metric
-- snapshot/all-or-nothing normalization on pre-pickup invalid batches.
--
-- Additive only. Replaces the body of normalize_invalid_prepickup_batch with a
-- hardened v2 implementation invoked by the existing verify/dispatch/accept
-- entry points (same public signatures; legacy v1 wrappers remain intact for
-- ticket #216). Normalization now:
--   * validates survivor metrics under lock against an expected survivor
--     snapshot + payout-config snapshot (stale_offer/invalid_payout/conflict
--     refused with no writes)
--   * requires complete all-or-nothing metrics (earning, base_pay, return_pay,
--     duration_seconds, eta_minutes) and applies them directly; no per-field
--     COALESCE mixing and no SQL-only payout fallback that leaves batched
--     duration/ETA behind — when metrics are unavailable normalization refuses
--   * clears memberships and deletes the batch row only after all validation
--     succeeds

CREATE OR REPLACE FUNCTION public.normalize_invalid_prepickup_batch_v2(
  p_batch_id UUID,
  p_metrics JSONB DEFAULT NULL,
  p_apply BOOLEAN DEFAULT true
) RETURNS TABLE (ok BOOLEAN, normalized BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_exists BOOLEAN := false;
  v_batch_rider_id UUID;
  v_member_count INTEGER := 0;
  v_valid_ready_count INTEGER := 0;
  v_valid_index_count INTEGER := 0;
  v_survivor_count INTEGER := 0;
  v_seen_count INTEGER := 0;
  v_payout JSONB;
  v_metric JSONB;
  v_expected JSONB;
  v_metric_order_id UUID;
  v_survivor RECORD;
  v_i INTEGER;
  v_earning NUMERIC;
  v_base_pay NUMERIC;
  v_return_pay NUMERIC;
  v_duration_num NUMERIC;
  v_eta_num NUMERIC;
  v_duration_seconds INTEGER;
  v_eta_minutes INTEGER;
  v_exp_status TEXT;
  v_exp_distance NUMERIC;
  v_exp_duration INTEGER;
  v_exp_lat DOUBLE PRECISION;
  v_exp_lng DOUBLE PRECISION;
  v_exp_prep TIMESTAMPTZ;
  v_exp_eta INTEGER;
  v_exp_earning NUMERIC;
  v_exp_base NUMERIC;
  v_exp_return NUMERIC;
  v_exp_peak NUMERIC;
  v_exp_base_flat NUMERIC;
  v_exp_base_per_km NUMERIC;
  v_exp_return_enabled BOOLEAN;
  v_exp_return_per_km INTEGER;
  v_exp_peak_enabled BOOLEAN;
  v_exp_peak_start TEXT;
  v_exp_peak_end TEXT;
  v_exp_peak_amount INTEGER;
  v_num NUMERIC;
  v_int_num NUMERIC;
  v_base_flat NUMERIC;
  v_base_per_km NUMERIC;
  v_return_enabled BOOLEAN;
  v_return_per_km INTEGER;
  v_peak_enabled BOOLEAN;
  v_peak_start TEXT;
  v_peak_end TEXT;
  v_peak_amount INTEGER;
  v_survivor_ids UUID[] := ARRAY[]::UUID[];
  v_earnings NUMERIC[] := ARRAY[]::NUMERIC[];
  v_base_pays NUMERIC[] := ARRAY[]::NUMERIC[];
  v_return_pays NUMERIC[] := ARRAY[]::NUMERIC[];
  v_durations INTEGER[] := ARRAY[]::INTEGER[];
  v_etas INTEGER[] := ARRAY[]::INTEGER[];
BEGIN
  IF p_batch_id IS NULL THEN
    RETURN QUERY SELECT true, false, 'missing'::text;
    RETURN;
  END IF;

  -- Lock all current batch members in deterministic id order, then the batch
  -- row, matching verify/dispatch/accept lock ordering.
  PERFORM 1
    FROM public.orders o
   WHERE o.batch_id = p_batch_id
   ORDER BY o.id
   FOR UPDATE;

  SELECT true, b.rider_id
    INTO v_batch_exists, v_batch_rider_id
    FROM public.batches b
   WHERE b.id = p_batch_id
   FOR UPDATE;
  IF NOT FOUND THEN
    v_batch_exists := false;
    v_batch_rider_id := NULL;
  END IF;

  -- Any collected/OFD/delivered/uncertain parcel protects the whole batch
  -- from legacy normalization. A cancelled member's cancelled pickup code is
  -- not progress; any other closed code (including a dispatched code on a
  -- cancelled row) is uncertain.
  IF EXISTS (
    SELECT 1
      FROM public.orders o
     WHERE o.batch_id = p_batch_id
       AND (
         o.order_status IN ('out_for_delivery', 'delivered')
         OR o.pickup_otp_verified_at IS NOT NULL
         OR o.rider_started_at IS NOT NULL
         OR EXISTS (
           SELECT 1
             FROM public.order_pickup_codes c
            WHERE c.order_id = o.id
              AND c.closed_at IS NOT NULL
              AND (o.order_status <> 'cancelled' OR c.closed_reason IS DISTINCT FROM 'cancelled')
         )
       )
  ) THEN
    RETURN QUERY SELECT true, false, 'protected'::text;
    RETURN;
  END IF;

  SELECT COUNT(*)
    INTO v_member_count
    FROM public.orders o
   WHERE o.batch_id = p_batch_id;
  IF v_member_count = 0 THEN
    RETURN QUERY SELECT true, false, 'empty'::text;
    RETURN;
  END IF;

  -- A valid pre-pickup automatic batch: existing matching batch row, exactly
  -- two ready uncollected assigned members with distinct indices 1 and 2.
  IF v_batch_exists AND v_batch_rider_id IS NOT NULL AND v_member_count = 2 THEN
    SELECT COUNT(*)
      INTO v_valid_ready_count
      FROM public.orders o
     WHERE o.batch_id = p_batch_id
       AND o.order_status = 'ready'
       AND o.pickup_otp_verified_at IS NULL
       AND o.rider_started_at IS NULL
       AND o.pickup_issue_at IS NULL
       AND o.rider_id = v_batch_rider_id
       AND o.batch_index IN (1, 2);
    SELECT COUNT(DISTINCT o.batch_index)
      INTO v_valid_index_count
      FROM public.orders o
     WHERE o.batch_id = p_batch_id
       AND o.batch_index IN (1, 2);
    IF v_valid_ready_count = 2 AND v_valid_index_count = 2 THEN
      RETURN QUERY SELECT true, false, 'valid'::text;
      RETURN;
    END IF;
  END IF;

  IF p_apply IS NOT TRUE THEN
    RETURN QUERY SELECT true, false, 'invalid'::text;
    RETURN;
  END IF;

  SELECT COUNT(*)
    INTO v_survivor_count
    FROM public.orders o
   WHERE o.batch_id = p_batch_id
     AND o.rider_id IS NOT NULL
     AND o.order_status NOT IN ('cancelled', 'delivered', 'out_for_delivery');

  IF v_survivor_count = 0 THEN
    IF p_metrics IS NOT NULL THEN
      IF jsonb_typeof(p_metrics) = 'array' THEN
        IF jsonb_array_length(p_metrics) > 0 THEN
          RETURN QUERY SELECT false, false, 'invalid_payout'::text;
          RETURN;
        END IF;
      ELSIF jsonb_typeof(p_metrics) = 'object'
        AND p_metrics ? 'survivors'
        AND jsonb_typeof(p_metrics -> 'survivors') = 'array'
        AND jsonb_array_length(p_metrics -> 'survivors') = 0 THEN
        NULL;
      ELSE
        RETURN QUERY SELECT false, false, 'invalid_payout'::text;
        RETURN;
      END IF;
    END IF;
  ELSE
    IF p_metrics IS NULL
       OR jsonb_typeof(p_metrics) IS DISTINCT FROM 'object'
       OR jsonb_typeof(p_metrics -> 'payout') IS DISTINCT FROM 'object'
       OR jsonb_typeof(p_metrics -> 'survivors') IS DISTINCT FROM 'array' THEN
      RETURN QUERY SELECT false, false, 'invalid_payout'::text;
      RETURN;
    END IF;

    IF jsonb_array_length(p_metrics -> 'survivors') <> v_survivor_count THEN
      RETURN QUERY SELECT false, false, 'conflict'::text;
      RETURN;
    END IF;

    v_payout := p_metrics -> 'payout';
    IF NOT (
      v_payout ? 'base_flat_up_to_2_km'
      AND v_payout ? 'base_per_km_above_2'
      AND v_payout ? 'return_pay_enabled'
      AND v_payout ? 'return_pay_per_km'
      AND v_payout ? 'peak_pay_enabled'
      AND v_payout ? 'peak_pay_start'
      AND v_payout ? 'peak_pay_end'
      AND v_payout ? 'peak_pay_amount'
    ) THEN
      RETURN QUERY SELECT false, false, 'invalid_payout'::text;
      RETURN;
    END IF;

    IF jsonb_typeof(v_payout -> 'base_flat_up_to_2_km') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_payout -> 'base_per_km_above_2') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_payout -> 'return_pay_enabled') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_payout -> 'return_pay_per_km') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_payout -> 'peak_pay_enabled') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_payout -> 'peak_pay_start') NOT IN ('string', 'null')
       OR jsonb_typeof(v_payout -> 'peak_pay_end') NOT IN ('string', 'null')
       OR jsonb_typeof(v_payout -> 'peak_pay_amount') IS DISTINCT FROM 'number' THEN
      RETURN QUERY SELECT false, false, 'invalid_payout'::text;
      RETURN;
    END IF;

    v_exp_base_flat := (v_payout ->> 'base_flat_up_to_2_km')::numeric;
    v_exp_base_per_km := (v_payout ->> 'base_per_km_above_2')::numeric;
    v_exp_return_enabled := (v_payout ->> 'return_pay_enabled')::boolean;
    v_int_num := (v_payout ->> 'return_pay_per_km')::numeric;
    v_num := (v_payout ->> 'peak_pay_amount')::numeric;
    IF v_exp_base_flat < 0 OR v_exp_base_per_km < 0
       OR v_int_num < 0 OR v_int_num > 2147483647 OR v_int_num <> trunc(v_int_num)
       OR v_num < 0 OR v_num > 2147483647 OR v_num <> trunc(v_num) THEN
      RETURN QUERY SELECT false, false, 'invalid_payout'::text;
      RETURN;
    END IF;
    v_exp_return_per_km := v_int_num::integer;
    v_exp_peak_enabled := (v_payout ->> 'peak_pay_enabled')::boolean;
    v_exp_peak_start := CASE WHEN jsonb_typeof(v_payout -> 'peak_pay_start') = 'string'
      THEN v_payout ->> 'peak_pay_start' ELSE NULL END;
    v_exp_peak_end := CASE WHEN jsonb_typeof(v_payout -> 'peak_pay_end') = 'string'
      THEN v_payout ->> 'peak_pay_end' ELSE NULL END;
    v_exp_peak_amount := v_num::integer;

    -- Payout settings snapshot under shared lock.
    v_base_flat := 20;
    v_base_per_km := 12;
    v_return_enabled := false;
    v_return_per_km := 3;
    v_peak_enabled := false;
    v_peak_start := NULL;
    v_peak_end := NULL;
    v_peak_amount := 0;

    SELECT COALESCE(a.rider_base_flat_upto_2_km, 20),
           COALESCE(a.rider_base_per_km_above_2, 12),
           COALESCE(a.return_pay_enabled, false),
           COALESCE(a.return_pay_per_km, 3),
           COALESCE(a.peak_pay_enabled, false),
           NULLIF(btrim(a.peak_pay_start), ''),
           NULLIF(btrim(a.peak_pay_end), ''),
           COALESCE(a.peak_pay_amount, 0)
      INTO v_base_flat, v_base_per_km, v_return_enabled, v_return_per_km,
           v_peak_enabled, v_peak_start, v_peak_end, v_peak_amount
      FROM public.app_settings a
     WHERE a.id = 'global'
     FOR SHARE;
    IF NOT FOUND THEN
      v_base_flat := 20;
      v_base_per_km := 12;
      v_return_enabled := false;
      v_return_per_km := 3;
      v_peak_enabled := false;
      v_peak_start := NULL;
      v_peak_end := NULL;
      v_peak_amount := 0;
    END IF;

    IF v_base_flat IS DISTINCT FROM v_exp_base_flat
       OR v_base_per_km IS DISTINCT FROM v_exp_base_per_km
       OR v_return_enabled IS DISTINCT FROM v_exp_return_enabled
       OR v_return_per_km IS DISTINCT FROM v_exp_return_per_km
       OR v_peak_enabled IS DISTINCT FROM v_exp_peak_enabled
       OR v_peak_start IS DISTINCT FROM v_exp_peak_start
       OR v_peak_end IS DISTINCT FROM v_exp_peak_end
       OR v_peak_amount IS DISTINCT FROM v_exp_peak_amount THEN
      RETURN QUERY SELECT false, false, 'stale_offer'::text;
      RETURN;
    END IF;

    FOR v_metric IN SELECT value FROM jsonb_array_elements(p_metrics -> 'survivors')
    LOOP
      IF jsonb_typeof(v_metric) IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_metric -> 'order_id') IS DISTINCT FROM 'string'
         OR (v_metric ->> 'order_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN QUERY SELECT false, false, 'invalid_payout'::text;
        RETURN;
      END IF;
      v_metric_order_id := (v_metric ->> 'order_id')::uuid;
      IF v_metric_order_id = ANY(v_survivor_ids) THEN
        RETURN QUERY SELECT false, false, 'conflict'::text;
        RETURN;
      END IF;

      SELECT o.id, o.order_status, o.distance_km, o.duration_seconds,
             o.lat, o.lng, o.prep_deadline, o.eta_minutes,
             o.rider_earning, o.rider_base_pay, o.rider_return_pay, o.rider_peak_pay
        INTO v_survivor
        FROM public.orders o
       WHERE o.id = v_metric_order_id
         AND o.batch_id = p_batch_id
         AND o.rider_id IS NOT NULL
         AND o.order_status NOT IN ('cancelled', 'delivered', 'out_for_delivery');
      IF NOT FOUND THEN
        RETURN QUERY SELECT false, false, 'conflict'::text;
        RETURN;
      END IF;

      IF NOT (
        v_metric ? 'earning'
        AND v_metric ? 'base_pay'
        AND v_metric ? 'return_pay'
        AND v_metric ? 'duration_seconds'
        AND v_metric ? 'eta_minutes'
      )
         OR jsonb_typeof(v_metric -> 'earning') IS DISTINCT FROM 'number'
         OR jsonb_typeof(v_metric -> 'base_pay') IS DISTINCT FROM 'number'
         OR jsonb_typeof(v_metric -> 'return_pay') IS DISTINCT FROM 'number'
         OR jsonb_typeof(v_metric -> 'duration_seconds') IS DISTINCT FROM 'number'
         OR jsonb_typeof(v_metric -> 'eta_minutes') IS DISTINCT FROM 'number' THEN
        RETURN QUERY SELECT false, false, 'invalid_payout'::text;
        RETURN;
      END IF;

      v_earning := (v_metric ->> 'earning')::numeric;
      v_base_pay := (v_metric ->> 'base_pay')::numeric;
      v_return_pay := (v_metric ->> 'return_pay')::numeric;
      v_duration_num := (v_metric ->> 'duration_seconds')::numeric;
      v_eta_num := (v_metric ->> 'eta_minutes')::numeric;
      IF v_earning < 0 OR v_base_pay < 0 OR v_return_pay < 0
         OR v_duration_num < 0 OR v_duration_num > 2147483647
         OR v_duration_num <> trunc(v_duration_num)
         OR v_eta_num < 0 OR v_eta_num > 2147483647
         OR v_eta_num <> trunc(v_eta_num) THEN
        RETURN QUERY SELECT false, false, 'invalid_payout'::text;
        RETURN;
      END IF;
      v_duration_seconds := v_duration_num::integer;
      v_eta_minutes := v_eta_num::integer;

      v_expected := v_metric -> 'expected';
      IF jsonb_typeof(v_expected) IS DISTINCT FROM 'object'
         OR NOT (
           v_expected ? 'status'
           AND v_expected ? 'distance_km'
           AND v_expected ? 'duration_seconds'
           AND v_expected ? 'lat'
           AND v_expected ? 'lng'
           AND v_expected ? 'prep_deadline'
           AND v_expected ? 'eta_minutes'
           AND v_expected ? 'rider_earning'
           AND v_expected ? 'rider_base_pay'
           AND v_expected ? 'rider_return_pay'
           AND v_expected ? 'rider_peak_pay'
         )
         OR jsonb_typeof(v_expected -> 'status') IS DISTINCT FROM 'string'
         OR jsonb_typeof(v_expected -> 'distance_km') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'duration_seconds') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'lat') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'lng') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'prep_deadline') NOT IN ('string', 'null')
         OR jsonb_typeof(v_expected -> 'eta_minutes') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'rider_earning') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'rider_base_pay') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'rider_return_pay') NOT IN ('number', 'null')
         OR jsonb_typeof(v_expected -> 'rider_peak_pay') NOT IN ('number', 'null') THEN
        RETURN QUERY SELECT false, false, 'invalid_payout'::text;
        RETURN;
      END IF;

      v_exp_status := v_expected ->> 'status';
      v_exp_distance := CASE WHEN jsonb_typeof(v_expected -> 'distance_km') = 'number'
        THEN (v_expected ->> 'distance_km')::numeric ELSE NULL END;
      v_exp_lat := CASE WHEN jsonb_typeof(v_expected -> 'lat') = 'number'
        THEN (v_expected ->> 'lat')::double precision ELSE NULL END;
      v_exp_lng := CASE WHEN jsonb_typeof(v_expected -> 'lng') = 'number'
        THEN (v_expected ->> 'lng')::double precision ELSE NULL END;
      v_exp_earning := CASE WHEN jsonb_typeof(v_expected -> 'rider_earning') = 'number'
        THEN (v_expected ->> 'rider_earning')::numeric ELSE NULL END;
      v_exp_base := CASE WHEN jsonb_typeof(v_expected -> 'rider_base_pay') = 'number'
        THEN (v_expected ->> 'rider_base_pay')::numeric ELSE NULL END;
      v_exp_return := CASE WHEN jsonb_typeof(v_expected -> 'rider_return_pay') = 'number'
        THEN (v_expected ->> 'rider_return_pay')::numeric ELSE NULL END;
      v_exp_peak := CASE WHEN jsonb_typeof(v_expected -> 'rider_peak_pay') = 'number'
        THEN (v_expected ->> 'rider_peak_pay')::numeric ELSE NULL END;

      IF jsonb_typeof(v_expected -> 'duration_seconds') = 'number' THEN
        v_int_num := (v_expected ->> 'duration_seconds')::numeric;
        IF v_int_num <> trunc(v_int_num) OR v_int_num < 0 OR v_int_num > 2147483647 THEN
          RETURN QUERY SELECT false, false, 'invalid_payout'::text;
          RETURN;
        END IF;
        v_exp_duration := v_int_num::integer;
      ELSE
        v_exp_duration := NULL;
      END IF;
      IF jsonb_typeof(v_expected -> 'eta_minutes') = 'number' THEN
        v_int_num := (v_expected ->> 'eta_minutes')::numeric;
        IF v_int_num <> trunc(v_int_num) OR v_int_num < 0 OR v_int_num > 2147483647 THEN
          RETURN QUERY SELECT false, false, 'invalid_payout'::text;
          RETURN;
        END IF;
        v_exp_eta := v_int_num::integer;
      ELSE
        v_exp_eta := NULL;
      END IF;

      IF jsonb_typeof(v_expected -> 'prep_deadline') = 'string' THEN
        BEGIN
          v_exp_prep := (v_expected ->> 'prep_deadline')::timestamptz;
        EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
          RETURN QUERY SELECT false, false, 'invalid_payout'::text;
          RETURN;
        END;
      ELSE
        v_exp_prep := NULL;
      END IF;

      IF v_survivor.order_status IS DISTINCT FROM v_exp_status
         OR v_survivor.distance_km IS DISTINCT FROM v_exp_distance
         OR v_survivor.duration_seconds IS DISTINCT FROM v_exp_duration
         OR (v_survivor.lat IS NULL) IS DISTINCT FROM (v_exp_lat IS NULL)
         OR (v_survivor.lng IS NULL) IS DISTINCT FROM (v_exp_lng IS NULL)
         OR (v_survivor.lat IS NOT NULL AND abs(v_survivor.lat - v_exp_lat) > 1e-7)
         OR (v_survivor.lng IS NOT NULL AND abs(v_survivor.lng - v_exp_lng) > 1e-7)
         OR v_survivor.prep_deadline IS DISTINCT FROM v_exp_prep
         OR v_survivor.eta_minutes IS DISTINCT FROM v_exp_eta
         OR v_survivor.rider_earning IS DISTINCT FROM v_exp_earning
         OR v_survivor.rider_base_pay IS DISTINCT FROM v_exp_base
         OR v_survivor.rider_return_pay IS DISTINCT FROM v_exp_return
         OR v_survivor.rider_peak_pay IS DISTINCT FROM v_exp_peak THEN
        RETURN QUERY SELECT false, false, 'stale_offer'::text;
        RETURN;
      END IF;

      v_survivor_ids := array_append(v_survivor_ids, v_metric_order_id);
      v_earnings := array_append(v_earnings, v_earning);
      v_base_pays := array_append(v_base_pays, v_base_pay);
      v_return_pays := array_append(v_return_pays, v_return_pay);
      v_durations := array_append(v_durations, v_duration_seconds);
      v_etas := array_append(v_etas, v_eta_minutes);
    END LOOP;

    v_seen_count := cardinality(v_survivor_ids);
    IF v_seen_count <> v_survivor_count THEN
      RETURN QUERY SELECT false, false, 'conflict'::text;
      RETURN;
    END IF;

    -- Apply all validated survivor metrics before clearing membership. All
    -- fields are written from the validated payload (no COALESCE mixing).
    FOR v_i IN 1..v_seen_count LOOP
      UPDATE public.orders o
         SET rider_earning = v_earnings[v_i],
             rider_base_pay = v_base_pays[v_i],
             rider_return_pay = v_return_pays[v_i],
             duration_seconds = v_durations[v_i],
             eta_minutes = v_etas[v_i]
       WHERE o.id = v_survivor_ids[v_i];
    END LOOP;
  END IF;

  UPDATE public.orders o
     SET batch_id = NULL,
         batch_index = NULL
   WHERE o.batch_id = p_batch_id;

  IF v_batch_exists THEN
    DELETE FROM public.batches b WHERE b.id = p_batch_id;
  END IF;

  RETURN QUERY SELECT true, true, 'normalized'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_invalid_prepickup_batch_v2(UUID, JSONB, BOOLEAN)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.normalize_invalid_prepickup_batch(
  p_batch_id UUID,
  p_solo_metrics JSONB DEFAULT NULL,
  p_apply BOOLEAN DEFAULT true
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result RECORD;
BEGIN
  SELECT *
    INTO v_result
    FROM public.normalize_invalid_prepickup_batch_v2(p_batch_id, p_solo_metrics, p_apply);
  IF COALESCE(p_apply, false) THEN
    RETURN COALESCE(v_result.normalized, false);
  END IF;
  RETURN COALESCE(v_result.ok, false) AND v_result.reason = 'invalid';
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_invalid_prepickup_batch(UUID, JSONB, BOOLEAN)
  FROM PUBLIC, anon, authenticated, service_role;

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
  v_seed_batch_id UUID;
  v_batch_id UUID;
  v_rider_id UUID;
  v_status TEXT;
  v_verified_at TIMESTAMPTZ;
  v_earliest_started_at TIMESTAMPTZ;
  v_norm RECORD;
BEGIN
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

  SELECT o.batch_id, o.rider_id, o.order_status, o.pickup_otp_verified_at
    INTO v_batch_id, v_rider_id, v_status, v_verified_at
    FROM public.orders o
   WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'not_found'::text;
    RETURN;
  END IF;

  IF v_batch_id IS NOT NULL AND v_batch_id IS DISTINCT FROM v_seed_batch_id THEN
    PERFORM 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
     ORDER BY o.id
     FOR UPDATE;
  END IF;

  IF v_rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT p_order_id, false, 'not_assigned'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL AND v_status IN ('out_for_delivery', 'delivered') THEN
    RETURN QUERY SELECT p_order_id, true, 'already_collected'::text;
    RETURN;
  END IF;

  IF v_status <> 'ready' THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, false, 'conflict'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_pickup_codes c
     WHERE c.order_id = p_order_id
       AND c.closed_at IS NOT NULL
  ) THEN
    RETURN QUERY SELECT p_order_id, false, 'code_closed'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_pickup_codes c
     WHERE c.order_id = p_order_id
       AND c.locked_until IS NOT NULL
       AND c.locked_until > now()
  ) THEN
    RETURN QUERY SELECT p_order_id, false, 'code_locked'::text;
    RETURN;
  END IF;

  IF v_batch_id IS NOT NULL THEN
    PERFORM 1 FROM public.batches b WHERE b.id = v_batch_id FOR UPDATE;
  END IF;

  IF v_batch_id IS NOT NULL THEN
    SELECT *
      INTO v_norm
      FROM public.normalize_invalid_prepickup_batch_v2(v_batch_id, p_solo_metrics, true);
    IF NOT COALESCE(v_norm.ok, false) THEN
      RETURN QUERY SELECT p_order_id, false, COALESCE(v_norm.reason, 'conflict'::text);
      RETURN;
    END IF;
    IF COALESCE(v_norm.normalized, false) THEN
      v_batch_id := NULL;
    END IF;
  END IF;

  SELECT MIN(o.rider_started_at)
    INTO v_earliest_started_at
    FROM public.orders o
   WHERE v_batch_id IS NOT NULL
     AND o.batch_id = v_batch_id
     AND o.id <> p_order_id
     AND o.rider_id = p_rider_id
     AND o.rider_started_at IS NOT NULL;

  UPDATE public.orders o
     SET order_status = 'out_for_delivery',
         pickup_otp_verified_at = now(),
         rider_started_at = COALESCE(LEAST(o.rider_started_at, v_earliest_started_at, now()), now()),
         manual_dispatch = false,
         manual_dispatch_note = 'Rider verified pickup code'
   WHERE o.id = p_order_id
     AND o.order_status = 'ready'
     AND o.pickup_otp_verified_at IS NULL;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  UPDATE public.order_pickup_codes c
     SET closed_at = now(),
         closed_reason = 'dispatched',
         closed_by = 'rider'
   WHERE c.order_id = p_order_id
     AND c.closed_at IS NULL;

  RETURN QUERY SELECT p_order_id, true, 'dispatched'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.verify_order_pickup_code_v2(UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_order_pickup_code_v2(UUID, UUID, JSONB)
  TO service_role;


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
  v_seed_batch_id UUID;
  v_batch_id UUID;
  v_rider_id UUID;
  v_status TEXT;
  v_verified_at TIMESTAMPTZ;
  v_earliest_started_at TIMESTAMPTZ;
  v_norm RECORD;
BEGIN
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

  SELECT o.batch_id, o.rider_id, o.order_status, o.pickup_otp_verified_at
    INTO v_batch_id, v_rider_id, v_status, v_verified_at
    FROM public.orders o
   WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'not_found'::text;
    RETURN;
  END IF;

  IF v_batch_id IS NOT NULL AND v_batch_id IS DISTINCT FROM v_seed_batch_id THEN
    PERFORM 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
     ORDER BY o.id
     FOR UPDATE;
  END IF;

  IF v_verified_at IS NOT NULL AND v_status IN ('out_for_delivery', 'delivered') THEN
    RETURN QUERY SELECT p_order_id, true, 'already_collected'::text;
    RETURN;
  END IF;

  IF v_status <> 'ready' THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, false, 'conflict'::text;
    RETURN;
  END IF;

  IF v_batch_id IS NOT NULL THEN
    PERFORM 1 FROM public.batches b WHERE b.id = v_batch_id FOR UPDATE;
  END IF;

  IF v_batch_id IS NOT NULL THEN
    SELECT *
      INTO v_norm
      FROM public.normalize_invalid_prepickup_batch_v2(v_batch_id, p_solo_metrics, true);
    IF NOT COALESCE(v_norm.ok, false) THEN
      RETURN QUERY SELECT p_order_id, false, COALESCE(v_norm.reason, 'conflict'::text);
      RETURN;
    END IF;
    IF COALESCE(v_norm.normalized, false) THEN
      v_batch_id := NULL;
    END IF;
  END IF;

  IF v_rider_id IS NOT NULL THEN
    SELECT MIN(o.rider_started_at)
      INTO v_earliest_started_at
      FROM public.orders o
     WHERE v_batch_id IS NOT NULL
       AND o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.rider_id = v_rider_id
       AND o.rider_started_at IS NOT NULL;
  END IF;

  UPDATE public.orders o
     SET order_status = 'out_for_delivery',
         pickup_otp_verified_at = now(),
         rider_started_at = CASE
           WHEN o.rider_id IS NOT NULL
             THEN COALESCE(LEAST(o.rider_started_at, v_earliest_started_at, now()), now())
           ELSE o.rider_started_at
         END,
         manual_dispatch = true,
         manual_dispatch_note = 'Owner dispatch: visual pickup code confirmed'
   WHERE o.id = p_order_id
     AND o.order_status = 'ready'
     AND o.pickup_otp_verified_at IS NULL;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  UPDATE public.order_pickup_codes c
     SET closed_at = now(),
         closed_reason = 'dispatched',
         closed_by = p_dispatched_by
   WHERE c.order_id = p_order_id
     AND c.closed_at IS NULL;

  RETURN QUERY SELECT p_order_id, true, 'dispatched'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.dispatch_order_pickup_v2(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_order_pickup_v2(UUID, TEXT, JSONB)
  TO service_role;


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

  SELECT COALESCE(a.rider_base_flat_upto_2_km, 20),
         COALESCE(a.rider_base_per_km_above_2, 12),
         COALESCE(a.return_pay_enabled, false),
         COALESCE(a.return_pay_per_km, 3),
         COALESCE(a.peak_pay_enabled, false),
         NULLIF(btrim(a.peak_pay_start), ''),
         NULLIF(btrim(a.peak_pay_end), ''),
         COALESCE(a.peak_pay_amount, 0)
    INTO v_base_flat, v_base_per_km, v_return_pay_enabled, v_return_pay_per_km,
         v_peak_pay_enabled, v_peak_pay_start, v_peak_pay_end, v_peak_pay_amount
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

