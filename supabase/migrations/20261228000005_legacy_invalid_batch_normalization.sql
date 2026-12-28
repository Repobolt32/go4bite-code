-- Spec #208 / Ticket #215: legacy invalid-batch normalization on write paths only.
--
-- Additive only. Repairs genuinely invalid pre-pickup batch metadata inside
-- the write RPCs that touch the order(s):
--   * acceptance self-check (accept_second_order_batch_v2 wrapper / v3)
--   * per-parcel pickup verification and owner dispatch
--   * cancellation and pickup-issue recovery already separate/restore through
--     their own write RPCs.
--
-- Reads never mutate batch membership or order state. A valid pre-pickup
-- automatic batch (two ready uncollected members, indices 1/2, same rider,
-- matching batch row) is left untouched. Any batch containing a collected,
-- out-for-delivery, delivered, pickup-verified, rider-started, or otherwise
-- uncertain parcel is protected and left untouched. Normal partial pickup is
-- therefore never normalized.
--
-- Repair clears batch_id/batch_index for every member, restores solo metrics
-- on surviving active assigned parcels (explicit helper-computed metrics when
-- supplied, otherwise SQL payout fallback preserving frozen peak pay), and
-- deletes the batch row after memberships clear (orders FK is RESTRICT).
-- Delivered/cancelled earnings are never rewritten.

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
  v_batch_exists BOOLEAN := false;
  v_batch_rider_id UUID;
  v_member_count INTEGER;
  v_valid_ready_count INTEGER;
  v_valid_index_count INTEGER;
  v_metric JSONB;
  v_metric_order_id UUID;
  v_earning NUMERIC;
  v_base_pay NUMERIC;
  v_return_pay NUMERIC;
  v_duration_seconds INTEGER;
  v_eta_minutes INTEGER;
  v_metric_ids UUID[] := ARRAY[]::UUID[];
  v_member RECORD;
  v_base_flat NUMERIC := 20;
  v_base_per_km NUMERIC := 12;
  v_return_enabled BOOLEAN := false;
  v_return_per_km NUMERIC := 3;
  v_base NUMERIC;
  v_return NUMERIC;
  v_peak NUMERIC;
BEGIN
  IF p_batch_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT true, b.rider_id
    INTO v_batch_exists, v_batch_rider_id
    FROM public.batches b
   WHERE b.id = p_batch_id;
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
    RETURN false;
  END IF;

  SELECT COUNT(*)
    INTO v_member_count
    FROM public.orders o
   WHERE o.batch_id = p_batch_id;
  IF v_member_count = 0 THEN
    RETURN false;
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
      RETURN false;
    END IF;
  END IF;

  IF NOT COALESCE(p_apply, false) THEN
    RETURN true;
  END IF;

  -- Explicit metrics computed by the action layer with the existing solo
  -- pricing/route helper. Validate defensively and apply only to active
  -- assigned members still referencing this batch.
  IF p_solo_metrics IS NOT NULL AND jsonb_typeof(p_solo_metrics) = 'array' THEN
    FOR v_metric IN SELECT value FROM jsonb_array_elements(p_solo_metrics)
    LOOP
      IF jsonb_typeof(v_metric) <> 'object'
         OR jsonb_typeof(v_metric -> 'order_id') IS DISTINCT FROM 'string' THEN
        CONTINUE;
      END IF;
      IF (v_metric ->> 'order_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        CONTINUE;
      END IF;
      v_metric_order_id := (v_metric ->> 'order_id')::uuid;

      v_earning := CASE WHEN jsonb_typeof(v_metric -> 'earning') = 'number'
        THEN (v_metric ->> 'earning')::numeric ELSE NULL END;
      v_base_pay := CASE WHEN jsonb_typeof(v_metric -> 'base_pay') = 'number'
        THEN (v_metric ->> 'base_pay')::numeric ELSE NULL END;
      v_return_pay := CASE WHEN jsonb_typeof(v_metric -> 'return_pay') = 'number'
        THEN (v_metric ->> 'return_pay')::numeric ELSE NULL END;
      v_duration_seconds := CASE WHEN jsonb_typeof(v_metric -> 'duration_seconds') = 'number'
        THEN (v_metric ->> 'duration_seconds')::numeric::integer ELSE NULL END;
      v_eta_minutes := CASE WHEN jsonb_typeof(v_metric -> 'eta_minutes') = 'number'
        THEN (v_metric ->> 'eta_minutes')::numeric::integer ELSE NULL END;

      IF (v_earning IS NOT NULL AND v_earning < 0)
         OR (v_base_pay IS NOT NULL AND v_base_pay < 0)
         OR (v_return_pay IS NOT NULL AND v_return_pay < 0)
         OR (v_duration_seconds IS NOT NULL AND v_duration_seconds < 0)
         OR (v_eta_minutes IS NOT NULL AND v_eta_minutes < 0)
         OR (v_earning IS NULL AND v_base_pay IS NULL AND v_return_pay IS NULL
             AND v_duration_seconds IS NULL AND v_eta_minutes IS NULL) THEN
        CONTINUE;
      END IF;

      UPDATE public.orders o
         SET rider_earning = COALESCE(v_earning, o.rider_earning),
             rider_base_pay = COALESCE(v_base_pay, o.rider_base_pay),
             rider_return_pay = COALESCE(v_return_pay, o.rider_return_pay),
             duration_seconds = COALESCE(v_duration_seconds, o.duration_seconds),
             eta_minutes = COALESCE(v_eta_minutes, o.eta_minutes)
       WHERE o.id = v_metric_order_id
         AND o.batch_id = p_batch_id
         AND o.rider_id IS NOT NULL
         AND o.order_status NOT IN ('cancelled', 'delivered', 'out_for_delivery');
      IF FOUND THEN
        v_metric_ids := array_append(v_metric_ids, v_metric_order_id);
      END IF;
    END LOOP;
  END IF;

  -- Fallback solo payout for any active assigned survivor without explicit
  -- metrics: same base/return slabs, frozen peak pay (legacy null = 0).
  SELECT COALESCE(a.rider_base_flat_upto_2_km, 20),
         COALESCE(a.rider_base_per_km_above_2, 12),
         COALESCE(a.return_pay_enabled, false),
         COALESCE(a.return_pay_per_km, 3)
    INTO v_base_flat, v_base_per_km, v_return_enabled, v_return_per_km
    FROM public.app_settings a
   WHERE a.id = 'global';
  IF NOT FOUND THEN
    v_base_flat := 20;
    v_base_per_km := 12;
    v_return_enabled := false;
    v_return_per_km := 3;
  END IF;

  FOR v_member IN
    SELECT o.id, o.distance_km, o.rider_peak_pay
      FROM public.orders o
     WHERE o.batch_id = p_batch_id
       AND o.rider_id IS NOT NULL
       AND o.order_status NOT IN ('cancelled', 'delivered', 'out_for_delivery')
     ORDER BY o.id
  LOOP
    IF NOT (v_member.id = ANY(v_metric_ids))
       AND v_member.distance_km IS NOT NULL
       AND v_member.distance_km > 0 THEN
      IF v_member.distance_km <= 2 THEN
        v_base := v_base_flat;
      ELSE
        v_base := ROUND(v_member.distance_km * v_base_per_km);
      END IF;
      v_return := CASE WHEN v_return_enabled
        THEN ROUND(v_member.distance_km * v_return_per_km) ELSE 0 END;
      v_peak := COALESCE(v_member.rider_peak_pay, 0);
      UPDATE public.orders o
         SET rider_earning = v_base + v_return + v_peak,
             rider_base_pay = v_base,
             rider_return_pay = v_return
       WHERE o.id = v_member.id;
    END IF;
  END LOOP;

  UPDATE public.orders o
     SET batch_id = NULL,
         batch_index = NULL
   WHERE o.batch_id = p_batch_id;

  IF v_batch_exists THEN
    DELETE FROM public.batches b WHERE b.id = p_batch_id;
  END IF;

  RETURN true;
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

  IF v_batch_id IS NOT NULL
     AND public.normalize_invalid_prepickup_batch(v_batch_id, p_solo_metrics, true) THEN
    v_batch_id := NULL;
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

CREATE OR REPLACE FUNCTION public.verify_order_pickup_code(
  p_order_id UUID,
  p_rider_id UUID
) RETURNS TABLE (order_id UUID, dispatched BOOLEAN, reason TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT * FROM public.verify_order_pickup_code_v2(p_order_id, p_rider_id, NULL);
$$;

REVOKE ALL ON FUNCTION public.verify_order_pickup_code(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_order_pickup_code(UUID, UUID)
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

  IF v_batch_id IS NOT NULL
     AND public.normalize_invalid_prepickup_batch(v_batch_id, p_solo_metrics, true) THEN
    v_batch_id := NULL;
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

CREATE OR REPLACE FUNCTION public.dispatch_order_pickup(
  p_order_id UUID,
  p_dispatched_by TEXT DEFAULT 'owner'
) RETURNS TABLE (order_id UUID, dispatched BOOLEAN, reason TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT * FROM public.dispatch_order_pickup_v2(p_order_id, p_dispatched_by, NULL);
$$;

REVOKE ALL ON FUNCTION public.dispatch_order_pickup(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_order_pickup(UUID, TEXT)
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
    PERFORM public.normalize_invalid_prepickup_batch(
      v_normalize_active_batch, p_active_solo_metrics, true
    );
  END IF;
  IF v_normalize_candidate_batch IS NOT NULL
     AND v_normalize_candidate_batch IS DISTINCT FROM v_normalize_active_batch THEN
    PERFORM public.normalize_invalid_prepickup_batch(
      v_normalize_candidate_batch, p_candidate_solo_metrics, true
    );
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

CREATE OR REPLACE FUNCTION public.accept_second_order_batch_v2(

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
  p_trip_distance_km NUMERIC DEFAULT NULL
) RETURNS TABLE (
  accepted BOOLEAN,
  batch_id UUID,
  order_ids UUID[],
  stop_order JSONB,
  reason TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT * FROM public.accept_second_order_batch_v2_core($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
    $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
    $21, $22, $23, $24, $25, $26, $27, $28, $29, $30,
    $31, $32, $33, $34, $35, $36, $37, $38, $39, $40,
    $41, $42, $43, $44, $45, NULL, NULL);
$$;

REVOKE ALL ON FUNCTION public.accept_second_order_batch_v2(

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
  p_trip_distance_km NUMERIC
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_second_order_batch_v2(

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
  p_trip_distance_km NUMERIC
) TO service_role;

CREATE OR REPLACE FUNCTION public.accept_second_order_batch_v3(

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
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT * FROM public.accept_second_order_batch_v2_core($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
    $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
    $21, $22, $23, $24, $25, $26, $27, $28, $29, $30,
    $31, $32, $33, $34, $35, $36, $37, $38, $39, $40,
    $41, $42, $43, $44, $45, $46, $47);
$$;

REVOKE ALL ON FUNCTION public.accept_second_order_batch_v3(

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
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_second_order_batch_v3(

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
) TO service_role;
