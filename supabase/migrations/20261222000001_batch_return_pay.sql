-- Ticket #179 (Spec #176): Return pay for batched trips — last stop only.
-- Additive migration: drops prior 14-arg join_batch/join_batch_held_pair and
-- 4-arg dissolve_batch overloads so no stale overload lingers, and recreates
-- them with optional DEFAULT NULL breakdown parameters to synchronize
-- rider_base_pay and rider_return_pay alongside rider_earning on combine and
-- dissolve.

DROP FUNCTION IF EXISTS public.join_batch(UUID, UUID, UUID, UUID, TEXT, JSONB, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT);
DROP FUNCTION IF EXISTS public.join_batch_held_pair(UUID, UUID, UUID, UUID, TEXT, JSONB, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT);
DROP FUNCTION IF EXISTS public.dissolve_batch(UUID, NUMERIC, INTEGER, INTEGER);

-- ---------------------------------------------------------------------------
-- join_batch: sync rider_base_pay and rider_return_pay (stop 1 = 0, stop 2 = last-stop return pay)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_batch(
  p_batch_id UUID,
  p_order_a_id UUID,
  p_order_b_id UUID,
  p_rider_id UUID,
  p_rider_phone TEXT,
  p_stop_order JSONB,
  p_earning_a NUMERIC,
  p_earning_b NUMERIC,
  p_trip_km NUMERIC,
  p_batched_eta_min_stop2 NUMERIC,
  p_solo_eta_min_stop2 NUMERIC,
  p_promise_min_stop2 NUMERIC,
  p_trip_dead_miles NUMERIC,
  p_created_by TEXT,
  p_base_pay_a NUMERIC DEFAULT NULL,
  p_return_pay_a NUMERIC DEFAULT NULL,
  p_base_pay_b NUMERIC DEFAULT NULL,
  p_return_pay_b NUMERIC DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active_count INTEGER;
  v_lat_a DOUBLE PRECISION;
  v_lng_a DOUBLE PRECISION;
  v_leg_a DOUBLE PRECISION;
  v_lat_b DOUBLE PRECISION;
  v_lng_b DOUBLE PRECISION;
  v_leg_b DOUBLE PRECISION;
BEGIN
  SELECT lat, lng, distance_km INTO v_lat_a, v_lng_a, v_leg_a
  FROM public.orders WHERE id = p_order_a_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch: order A (%) not found', p_order_a_id;
  END IF;

  SELECT lat, lng, distance_km INTO v_lat_b, v_lng_b, v_leg_b
  FROM public.orders WHERE id = p_order_b_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch: order B (%) not found', p_order_b_id;
  END IF;

  IF v_lat_a IS NULL OR v_lng_a IS NULL OR v_lat_b IS NULL OR v_lng_b IS NULL THEN
    RAISE EXCEPTION 'join_batch: missing stop coordinates';
  END IF;

  -- DELAY GATE — mirrors isDelayBatchable (src/lib/batch.ts), PROMISE_BUFFER_MIN = 10.
  IF p_batched_eta_min_stop2 IS NULL OR p_solo_eta_min_stop2 IS NULL OR p_promise_min_stop2 IS NULL THEN
    RAISE EXCEPTION 'batch_delay_rule_failed: missing delay-gate inputs';
  END IF;
  IF p_batched_eta_min_stop2 > p_solo_eta_min_stop2 + 10 THEN
    RAISE EXCEPTION 'batch_delay_rule_failed: stop-2 delay exceeds buffer';
  END IF;
  IF p_batched_eta_min_stop2 > p_promise_min_stop2 THEN
    RAISE EXCEPTION 'batch_delay_rule_failed: stop-2 misses promise';
  END IF;

  -- Guard: rider active-count after join <= BATCH_MAX_SIZE (2, MVP).
  SELECT COUNT(*) INTO v_active_count FROM public.orders
  WHERE rider_id = p_rider_id
    AND order_status NOT IN ('delivered', 'cancelled');
  IF v_active_count + 1 > 2 THEN
    RAISE EXCEPTION 'join_batch: rider already at batch cap';
  END IF;

  -- Parent batch row MUST exist before any orders.batch_id update — the
  -- immediate FK orders_batch_id_fkey rejects the update otherwise (PG 23503).
  INSERT INTO public.batches
    (id, rider_id, order_ids, stop_order, trip_distance_km, trip_dead_miles, created_by)
  VALUES
    (p_batch_id, p_rider_id, ARRAY[p_order_a_id, p_order_b_id], p_stop_order, p_trip_km, p_trip_dead_miles, p_created_by);

  -- A: must be preparing|ready, held by target rider, unbatched.
  UPDATE public.orders
  SET batch_id = p_batch_id,
      batch_index = 1,
      rider_earning = p_earning_a,
      rider_base_pay = COALESCE(p_base_pay_a, rider_base_pay),
      rider_return_pay = COALESCE(p_return_pay_a, rider_return_pay)
  WHERE id = p_order_a_id
    AND rider_id = p_rider_id
    AND order_status IN ('preparing', 'ready')
    AND batch_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch: order A (%) not eligible (must be preparing|ready, held by rider, unbatched)', p_order_a_id;
  END IF;

  -- B: must be ready, unassigned, unbatched.
  UPDATE public.orders
  SET rider_id = p_rider_id,
      rider_phone = p_rider_phone,
      batch_id = p_batch_id,
      batch_index = 2,
      rider_earning = p_earning_b,
      rider_base_pay = COALESCE(p_base_pay_b, rider_base_pay),
      rider_return_pay = COALESCE(p_return_pay_b, rider_return_pay)
  WHERE id = p_order_b_id
    AND rider_id IS NULL
    AND order_status = 'ready'
    AND batch_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch: order B (%) not eligible (must be ready, unassigned, unbatched)', p_order_b_id;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- join_batch_held_pair: sync rider_base_pay and rider_return_pay
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_batch_held_pair(
  p_batch_id UUID,
  p_order_a_id UUID,
  p_order_b_id UUID,
  p_rider_id UUID,
  p_rider_phone TEXT,
  p_stop_order JSONB,
  p_earning_a NUMERIC,
  p_earning_b NUMERIC,
  p_trip_km NUMERIC,
  p_batched_eta_min_stop2 NUMERIC,
  p_solo_eta_min_stop2 NUMERIC,
  p_promise_min_stop2 NUMERIC,
  p_trip_dead_miles NUMERIC,
  p_created_by TEXT,
  p_base_pay_a NUMERIC DEFAULT NULL,
  p_return_pay_a NUMERIC DEFAULT NULL,
  p_base_pay_b NUMERIC DEFAULT NULL,
  p_return_pay_b NUMERIC DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active_count INTEGER;
  v_lat_a DOUBLE PRECISION;
  v_lng_a DOUBLE PRECISION;
  v_leg_a DOUBLE PRECISION;
  v_lat_b DOUBLE PRECISION;
  v_lng_b DOUBLE PRECISION;
  v_leg_b DOUBLE PRECISION;
BEGIN
  SELECT lat, lng, distance_km INTO v_lat_a, v_lng_a, v_leg_a
  FROM public.orders WHERE id = p_order_a_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch_held_pair: order A (%) not found', p_order_a_id;
  END IF;

  SELECT lat, lng, distance_km INTO v_lat_b, v_lng_b, v_leg_b
  FROM public.orders WHERE id = p_order_b_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch_held_pair: order B (%) not found', p_order_b_id;
  END IF;

  IF v_lat_a IS NULL OR v_lng_a IS NULL OR v_lat_b IS NULL OR v_lng_b IS NULL THEN
    RAISE EXCEPTION 'join_batch_held_pair: missing stop coordinates';
  END IF;

  -- DELAY GATE — mirrors isDelayBatchable (src/lib/batch.ts), PROMISE_BUFFER_MIN = 10.
  IF p_batched_eta_min_stop2 IS NULL OR p_solo_eta_min_stop2 IS NULL OR p_promise_min_stop2 IS NULL THEN
    RAISE EXCEPTION 'batch_delay_rule_failed: missing delay-gate inputs';
  END IF;
  IF p_batched_eta_min_stop2 > p_solo_eta_min_stop2 + 10 THEN
    RAISE EXCEPTION 'batch_delay_rule_failed: stop-2 delay exceeds buffer';
  END IF;
  IF p_batched_eta_min_stop2 > p_promise_min_stop2 THEN
    RAISE EXCEPTION 'batch_delay_rule_failed: stop-2 misses promise';
  END IF;

  -- Cap assertion: both orders inside the rider's counted active set AND no
  -- third active order exists (activeCount = 2, not vacuous <= 2).
  SELECT COUNT(*) INTO v_active_count FROM public.orders
  WHERE rider_id = p_rider_id
    AND order_status NOT IN ('delivered', 'cancelled');
  IF v_active_count <> 2 THEN
    RAISE EXCEPTION 'join_batch_held_pair: rider must hold exactly 2 active orders (found %)', v_active_count;
  END IF;

  -- Parent batch row MUST exist before any orders.batch_id update (PG 23503).
  INSERT INTO public.batches
    (id, rider_id, order_ids, stop_order, trip_distance_km, trip_dead_miles, created_by)
  VALUES
    (p_batch_id, p_rider_id, ARRAY[p_order_a_id, p_order_b_id], p_stop_order, p_trip_km, p_trip_dead_miles, p_created_by);

  -- A: must be preparing|ready, held by target rider, unbatched.
  UPDATE public.orders
  SET batch_id = p_batch_id,
      batch_index = 1,
      rider_earning = p_earning_a,
      rider_base_pay = COALESCE(p_base_pay_a, rider_base_pay),
      rider_return_pay = COALESCE(p_return_pay_a, rider_return_pay)
  WHERE id = p_order_a_id
    AND rider_id = p_rider_id
    AND order_status IN ('preparing', 'ready')
    AND batch_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch_held_pair: order A (%) not eligible (must be preparing|ready, held by rider, unbatched)', p_order_a_id;
  END IF;

  -- B: same-rider held pair — B must ALSO be held by the target rider.
  UPDATE public.orders
  SET rider_phone = p_rider_phone,
      batch_id = p_batch_id,
      batch_index = 2,
      rider_earning = p_earning_b,
      rider_base_pay = COALESCE(p_base_pay_b, rider_base_pay),
      rider_return_pay = COALESCE(p_return_pay_b, rider_return_pay)
  WHERE id = p_order_b_id
    AND rider_id = p_rider_id
    AND order_status IN ('preparing', 'ready')
    AND batch_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'join_batch_held_pair: order B (%) not eligible (must be preparing|ready, held by same rider, unbatched)', p_order_b_id;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- dissolve_batch: restore survivor solo base_pay + return_pay alongside earning
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dissolve_batch(
  p_order_id UUID,
  p_survivor_earning NUMERIC DEFAULT NULL,
  p_solo_duration_seconds INTEGER DEFAULT NULL,
  p_solo_eta_minutes INTEGER DEFAULT NULL,
  p_survivor_base_pay NUMERIC DEFAULT NULL,
  p_survivor_return_pay NUMERIC DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_batch_id UUID;
  v_dispatched INTEGER;
  v_survivor_id UUID;
BEGIN
  SELECT batch_id INTO v_batch_id
  FROM public.orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'dissolve_batch: order % not found', p_order_id;
  END IF;

  IF v_batch_id IS NULL THEN
    RETURN;
  END IF;

  -- Serialize concurrent dissolves of the same batch (both stops can be
  -- cancelled at once); same advisory-lock pattern as the rider cap trigger.
  PERFORM pg_advisory_xact_lock(hashtext('dissolve_batch:' || v_batch_id::text));

  -- Re-read under the lock: a racing dissolve may have cleared membership.
  SELECT batch_id INTO v_batch_id
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF v_batch_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM 1 FROM public.orders WHERE batch_id = v_batch_id FOR UPDATE;

  SELECT COUNT(*) INTO v_dispatched
  FROM public.orders
  WHERE batch_id = v_batch_id
    AND order_status IN ('out_for_delivery', 'delivered');

  IF v_dispatched > 0 THEN
    RAISE EXCEPTION 'dissolve_batch: batch already dispatched';
  END IF;

  SELECT id INTO v_survivor_id
  FROM public.orders
  WHERE batch_id = v_batch_id
    AND id <> p_order_id
    AND order_status <> 'cancelled'
  LIMIT 1;

  -- Clear every member first: the FK is ON DELETE RESTRICT.
  UPDATE public.orders
  SET batch_id = NULL,
      batch_index = NULL
  WHERE batch_id = v_batch_id;

  IF v_survivor_id IS NOT NULL THEN
    UPDATE public.orders
    SET rider_earning = COALESCE(p_survivor_earning, rider_earning),
        rider_base_pay = COALESCE(p_survivor_base_pay, rider_base_pay),
        rider_return_pay = COALESCE(p_survivor_return_pay, rider_return_pay),
        duration_seconds = COALESCE(p_solo_duration_seconds, duration_seconds),
        eta_minutes = COALESCE(p_solo_eta_minutes, eta_minutes)
    WHERE id = v_survivor_id;
  END IF;

  DELETE FROM public.batches WHERE id = v_batch_id;
END;
$$;

REVOKE ALL ON FUNCTION public.join_batch(UUID, UUID, UUID, UUID, TEXT, JSONB, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.join_batch_held_pair(UUID, UUID, UUID, UUID, TEXT, JSONB, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dissolve_batch(UUID, NUMERIC, INTEGER, INTEGER, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.join_batch(UUID, UUID, UUID, UUID, TEXT, JSONB, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.join_batch_held_pair(UUID, UUID, UUID, UUID, TEXT, JSONB, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.dissolve_batch(UUID, NUMERIC, INTEGER, INTEGER, NUMERIC, NUMERIC)
  TO service_role;
