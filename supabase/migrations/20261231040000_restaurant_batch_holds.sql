-- Spec #225 workstream A (tickets #231-#236): restaurant batch holds.
-- Additive, restaurant-neutral. A rider who has reached the restaurant with
-- one accepted order may receive a second-order offer when each parcel is
-- ready or within the last five minutes of its preparation estimate. Accepting
-- starts one fixed five-minute hold that either succeeds when both parcels
-- become ready strictly before expiry or releases the second parcel and
-- restores both orders' pre-hold payouts from the acceptance snapshot.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS restaurant_arrived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS restaurant_arrival_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS restaurant_arrival_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS batching_suppressed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.batch_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  active_order_id UUID NOT NULL,
  candidate_order_id UUID NOT NULL,
  first_order_id UUID NOT NULL,
  second_order_id UUID NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded', 'expired', 'cancelled')),
  cancelled_order_id UUID,
  active_snapshot JSONB NOT NULL,
  candidate_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_batch_holds_batch_id
  ON public.batch_holds(batch_id);
CREATE INDEX IF NOT EXISTS idx_batch_holds_live_expiry
  ON public.batch_holds(expires_at)
  WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS idx_batch_holds_active_order
  ON public.batch_holds(active_order_id);
CREATE INDEX IF NOT EXISTS idx_batch_holds_candidate_order
  ON public.batch_holds(candidate_order_id);
CREATE INDEX IF NOT EXISTS idx_batch_holds_rider
  ON public.batch_holds(rider_id);

ALTER TABLE public.batch_holds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages batch holds" ON public.batch_holds;
CREATE POLICY "Service role manages batch holds"
  ON public.batch_holds FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- Dedupe targeted hold-offer pushes per eligible pair.
CREATE TABLE IF NOT EXISTS public.batch_hold_offer_alerts (
  rider_id UUID NOT NULL,
  active_order_id UUID NOT NULL,
  candidate_order_id UUID NOT NULL,
  alerted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (rider_id, active_order_id, candidate_order_id)
);

ALTER TABLE public.batch_hold_offer_alerts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages batch hold offer alerts" ON public.batch_hold_offer_alerts;
CREATE POLICY "Service role manages batch hold offer alerts"
  ON public.batch_hold_offer_alerts FOR ALL TO service_role
  USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.batch_hold_restaurant_coords()
RETURNS TABLE (lat DOUBLE PRECISION, lng DOUBLE PRECISION)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT a.resto_lat, a.resto_lng
    FROM public.app_settings a
   WHERE a.id IN ('1', 'global')
     AND a.resto_lat IS NOT NULL
     AND a.resto_lng IS NOT NULL
   ORDER BY CASE WHEN a.id = '1' THEN 0 ELSE 1 END
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.batch_hold_restaurant_coords()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.batch_hold_restaurant_coords() TO service_role;

CREATE OR REPLACE FUNCTION public.batch_hold_distance_km(
  p_lat_a DOUBLE PRECISION,
  p_lng_a DOUBLE PRECISION,
  p_lat_b DOUBLE PRECISION,
  p_lng_b DOUBLE PRECISION
) RETURNS DOUBLE PRECISION
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT 2 * 6371 * asin(sqrt(
    pow(sin(radians(p_lat_a - p_lat_b) / 2), 2) +
    cos(radians(p_lat_b)) * cos(radians(p_lat_a)) *
    pow(sin(radians(p_lng_a - p_lng_b) / 2), 2)
  ));
$$;

REVOKE ALL ON FUNCTION public.batch_hold_distance_km(DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.batch_hold_distance_km(DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION)
  TO service_role;

-- Ticket #231: record arrival at the restaurant from a fresh, in-tolerance
-- server-recorded rider location. Idempotent; never changes order status.
CREATE OR REPLACE FUNCTION public.record_restaurant_arrival(
  p_order_id UUID,
  p_rider_id UUID
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  arrived_at TIMESTAMPTZ,
  arrival_lat DOUBLE PRECISION,
  arrival_lng DOUBLE PRECISION
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_rider RECORD;
  v_resto RECORD;
  v_lat DOUBLE PRECISION;
  v_lng DOUBLE PRECISION;
  v_dist DOUBLE PRECISION;
  v_arrived TIMESTAMPTZ;
  v_arr_lat DOUBLE PRECISION;
  v_arr_lng DOUBLE PRECISION;
BEGIN
  IF p_order_id IS NULL OR p_rider_id IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'invalid_request'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  SELECT * INTO v_order
    FROM public.orders o
   WHERE o.id = p_order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.order_status IS NULL OR v_order.order_status NOT IN ('preparing', 'ready') THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'invalid_state'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.pickup_otp_verified_at IS NOT NULL
     OR v_order.rider_started_at IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.order_pickup_codes c
        WHERE c.order_id = p_order_id AND c.closed_at IS NOT NULL
     ) THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'pickup_started'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  SELECT r.current_location, r.location_updated_at
    INTO v_rider
    FROM public.riders r
   WHERE r.id = p_rider_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'rider_not_found'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_rider.current_location IS NULL
     OR jsonb_typeof(v_rider.current_location) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_rider.current_location -> 'lat') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_rider.current_location -> 'lng') IS DISTINCT FROM 'number' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'missing_location'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_rider.location_updated_at IS NULL
     OR v_rider.location_updated_at > now()
     OR v_rider.location_updated_at < now() - interval '60 seconds' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'stale_location'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  SELECT * INTO v_resto FROM public.batch_hold_restaurant_coords();
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'restaurant_unavailable'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  v_lat := (v_rider.current_location ->> 'lat')::DOUBLE PRECISION;
  v_lng := (v_rider.current_location ->> 'lng')::DOUBLE PRECISION;
  v_dist := public.batch_hold_distance_km(v_lat, v_lng, v_resto.lat, v_resto.lng);
  IF v_dist IS NULL OR v_dist > 0.2 THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'too_far'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.restaurant_arrived_at IS NOT NULL THEN
    RETURN QUERY SELECT 'existing'::TEXT, NULL::TEXT, v_order.restaurant_arrived_at, v_order.restaurant_arrival_lat, v_order.restaurant_arrival_lng;
    RETURN;
  END IF;

  UPDATE public.orders o
     SET restaurant_arrived_at = now(),
         restaurant_arrival_lat = v_lat,
         restaurant_arrival_lng = v_lng,
         updated_at = now()
   WHERE o.id = p_order_id
   RETURNING o.restaurant_arrived_at, o.restaurant_arrival_lat, o.restaurant_arrival_lng
   INTO v_arrived, v_arr_lat, v_arr_lng;

  RETURN QUERY SELECT 'recorded'::TEXT, NULL::TEXT, v_arrived, v_arr_lat, v_arr_lng;
END;
$$;

REVOKE ALL ON FUNCTION public.record_restaurant_arrival(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_restaurant_arrival(UUID, UUID) TO service_role;

-- Internal resolution helpers -------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_batch_hold_expired_internal(p_hold_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hold public.batch_holds%ROWTYPE;
  v_candidate_snap JSONB;
  v_active_snap JSONB;
BEGIN
  SELECT * INTO v_hold
    FROM public.batch_holds h
   WHERE h.id = p_hold_id
   FOR UPDATE;
  IF NOT FOUND OR v_hold.outcome IS NOT NULL THEN
    RETURN;
  END IF;
  IF now() < v_hold.expires_at THEN
    RETURN;
  END IF;

  -- Claim the hold before touching orders so nested expiry triggers no-op.
  UPDATE public.batch_holds h
     SET outcome = 'expired',
         resolved_at = now(),
         updated_at = now()
   WHERE h.id = p_hold_id;

  PERFORM 1
    FROM public.orders o
   WHERE o.id IN (v_hold.active_order_id, v_hold.candidate_order_id)
   ORDER BY o.id
   FOR UPDATE;

  v_candidate_snap := v_hold.candidate_snapshot;
  v_active_snap := v_hold.active_snapshot;

  UPDATE public.orders o
     SET rider_id = (v_candidate_snap ->> 'rider_id')::UUID,
         rider_phone = v_candidate_snap ->> 'rider_phone',
         rider_accepted_at = (v_candidate_snap ->> 'rider_accepted_at')::TIMESTAMPTZ,
         batch_id = NULL,
         batch_index = NULL,
         rider_earning = (v_candidate_snap ->> 'rider_earning')::NUMERIC,
         rider_base_pay = (v_candidate_snap ->> 'rider_base_pay')::NUMERIC,
         rider_return_pay = (v_candidate_snap ->> 'rider_return_pay')::NUMERIC,
         rider_peak_pay = (v_candidate_snap ->> 'rider_peak_pay')::NUMERIC,
         updated_at = now()
   WHERE o.id = v_hold.candidate_order_id;

  UPDATE public.orders o
     SET rider_id = (v_active_snap ->> 'rider_id')::UUID,
         rider_phone = v_active_snap ->> 'rider_phone',
         rider_accepted_at = (v_active_snap ->> 'rider_accepted_at')::TIMESTAMPTZ,
         batch_id = NULL,
         batch_index = NULL,
         rider_earning = (v_active_snap ->> 'rider_earning')::NUMERIC,
         rider_base_pay = (v_active_snap ->> 'rider_base_pay')::NUMERIC,
         rider_return_pay = (v_active_snap ->> 'rider_return_pay')::NUMERIC,
         rider_peak_pay = (v_active_snap ->> 'rider_peak_pay')::NUMERIC,
         batching_suppressed_at = COALESCE(o.batching_suppressed_at, now()),
         updated_at = now()
   WHERE o.id = v_hold.active_order_id;

  DELETE FROM public.batches b
   WHERE b.id = v_hold.batch_id
     AND NOT EXISTS (
       SELECT 1 FROM public.orders o WHERE o.batch_id = v_hold.batch_id
     );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_batch_hold_expired_internal(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_batch_hold_expired_internal(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_batch_hold_cancelled_internal(
  p_hold_id UUID,
  p_cancelled_order_id UUID
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hold public.batch_holds%ROWTYPE;
  v_snap JSONB;
BEGIN
  SELECT * INTO v_hold
    FROM public.batch_holds h
   WHERE h.id = p_hold_id
   FOR UPDATE;
  IF NOT FOUND OR v_hold.outcome IS NOT NULL THEN
    RETURN;
  END IF;

  UPDATE public.batch_holds h
     SET outcome = 'cancelled',
         cancelled_order_id = p_cancelled_order_id,
         resolved_at = now(),
         updated_at = now()
   WHERE h.id = p_hold_id;

  PERFORM 1
    FROM public.orders o
   WHERE o.id IN (v_hold.active_order_id, v_hold.candidate_order_id)
   ORDER BY o.id
   FOR UPDATE;

  IF p_cancelled_order_id = v_hold.candidate_order_id THEN
    -- B cancelled: A stays with the rider solo, pre-hold payout restored,
    -- further batching suppressed for this trip.
    v_snap := v_hold.active_snapshot;
    UPDATE public.orders o
       SET rider_id = (v_snap ->> 'rider_id')::UUID,
           rider_phone = v_snap ->> 'rider_phone',
           rider_accepted_at = (v_snap ->> 'rider_accepted_at')::TIMESTAMPTZ,
           batch_id = NULL,
           batch_index = NULL,
           rider_earning = (v_snap ->> 'rider_earning')::NUMERIC,
           rider_base_pay = (v_snap ->> 'rider_base_pay')::NUMERIC,
           rider_return_pay = (v_snap ->> 'rider_return_pay')::NUMERIC,
           rider_peak_pay = (v_snap ->> 'rider_peak_pay')::NUMERIC,
           batching_suppressed_at = COALESCE(o.batching_suppressed_at, now()),
           updated_at = now()
     WHERE o.id = v_hold.active_order_id;
    UPDATE public.orders o
       SET batch_id = NULL, batch_index = NULL, updated_at = now()
     WHERE o.id = v_hold.candidate_order_id;
  ELSIF p_cancelled_order_id = v_hold.active_order_id THEN
    -- A cancelled: B returns to the pool with its pre-hold state restored.
    v_snap := v_hold.candidate_snapshot;
    UPDATE public.orders o
       SET rider_id = (v_snap ->> 'rider_id')::UUID,
           rider_phone = v_snap ->> 'rider_phone',
           rider_accepted_at = (v_snap ->> 'rider_accepted_at')::TIMESTAMPTZ,
           batch_id = NULL,
           batch_index = NULL,
           rider_earning = (v_snap ->> 'rider_earning')::NUMERIC,
           rider_base_pay = (v_snap ->> 'rider_base_pay')::NUMERIC,
           rider_return_pay = (v_snap ->> 'rider_return_pay')::NUMERIC,
           rider_peak_pay = (v_snap ->> 'rider_peak_pay')::NUMERIC,
           updated_at = now()
     WHERE o.id = v_hold.candidate_order_id;
    UPDATE public.orders o
       SET batch_id = NULL, batch_index = NULL, updated_at = now()
     WHERE o.id = v_hold.active_order_id;
  END IF;

  DELETE FROM public.batches b
   WHERE b.id = v_hold.batch_id
     AND NOT EXISTS (
       SELECT 1 FROM public.orders o WHERE o.batch_id = v_hold.batch_id
     );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_batch_hold_cancelled_internal(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_batch_hold_cancelled_internal(UUID, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_batch_hold_success_if_ready(p_hold_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hold public.batch_holds%ROWTYPE;
  v_active_status TEXT;
  v_candidate_status TEXT;
BEGIN
  SELECT * INTO v_hold
    FROM public.batch_holds h
   WHERE h.id = p_hold_id
   FOR UPDATE;
  IF NOT FOUND OR v_hold.outcome IS NOT NULL THEN
    RETURN v_hold.outcome;
  END IF;

  IF now() >= v_hold.expires_at THEN
    PERFORM public.resolve_batch_hold_expired_internal(p_hold_id);
    RETURN 'expired';
  END IF;

  SELECT o.order_status INTO v_active_status FROM public.orders o WHERE o.id = v_hold.active_order_id;
  SELECT o.order_status INTO v_candidate_status FROM public.orders o WHERE o.id = v_hold.candidate_order_id;

  IF v_active_status = 'ready' AND v_candidate_status = 'ready' THEN
    UPDATE public.batch_holds h
       SET outcome = 'succeeded',
           resolved_at = now(),
           updated_at = now()
     WHERE h.id = p_hold_id;
    RETURN 'succeeded';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_batch_hold_success_if_ready(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_batch_hold_success_if_ready(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_expired_batch_holds_for_order(p_order_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INTEGER := 0;
  v_rec RECORD;
BEGIN
  IF p_order_id IS NULL THEN
    RETURN 0;
  END IF;
  FOR v_rec IN
    SELECT h.id
      FROM public.batch_holds h
     WHERE h.outcome IS NULL
       AND h.expires_at <= now()
       AND (
         h.active_order_id = p_order_id
         OR h.candidate_order_id = p_order_id
         OR h.batch_id IN (
           SELECT o.batch_id FROM public.orders o
            WHERE o.id = p_order_id AND o.batch_id IS NOT NULL
         )
       )
     ORDER BY h.expires_at
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.resolve_batch_hold_expired_internal(v_rec.id);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_expired_batch_holds_for_order(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_expired_batch_holds_for_order(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_expired_batch_holds_for_batch(p_batch_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INTEGER := 0;
  v_rec RECORD;
BEGIN
  IF p_batch_id IS NULL THEN
    RETURN 0;
  END IF;
  FOR v_rec IN
    SELECT h.id
      FROM public.batch_holds h
     WHERE h.outcome IS NULL
       AND h.expires_at <= now()
       AND h.batch_id = p_batch_id
     ORDER BY h.expires_at
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.resolve_batch_hold_expired_internal(v_rec.id);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_expired_batch_holds_for_batch(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_expired_batch_holds_for_batch(UUID) TO service_role;

-- Ticket #234: periodic expiry resolver (database clock, phone-offline safe).
CREATE OR REPLACE FUNCTION public.resolve_expired_batch_holds(p_limit INTEGER DEFAULT 100)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INTEGER := 0;
  v_rec RECORD;
BEGIN
  FOR v_rec IN
    SELECT h.id
      FROM public.batch_holds h
     WHERE h.outcome IS NULL
       AND h.expires_at <= now()
     ORDER BY h.expires_at
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500))
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.resolve_batch_hold_expired_internal(v_rec.id);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_expired_batch_holds(INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_expired_batch_holds(INTEGER) TO service_role;

-- Ready transition resolves live holds: success strictly before expiry,
-- expiry at/after expiry. Cancellation resolves in the cancelling transaction.
CREATE OR REPLACE FUNCTION public.batch_hold_on_order_status_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec RECORD;
BEGIN
  IF NEW.order_status = 'cancelled' AND OLD.order_status IS DISTINCT FROM 'cancelled' THEN
    FOR v_rec IN
      SELECT h.id
        FROM public.batch_holds h
       WHERE h.outcome IS NULL
         AND (h.active_order_id = NEW.id OR h.candidate_order_id = NEW.id)
       ORDER BY h.expires_at
    LOOP
      PERFORM public.resolve_batch_hold_cancelled_internal(v_rec.id, NEW.id);
    END LOOP;
  ELSIF NEW.order_status = 'ready' AND OLD.order_status IS DISTINCT FROM 'ready' THEN
    FOR v_rec IN
      SELECT h.id
        FROM public.batch_holds h
       WHERE h.outcome IS NULL
         AND (h.active_order_id = NEW.id OR h.candidate_order_id = NEW.id)
       ORDER BY h.expires_at
    LOOP
      PERFORM public.resolve_batch_hold_success_if_ready(v_rec.id);
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_batch_hold_on_order_status_change ON public.orders;
CREATE TRIGGER trg_batch_hold_on_order_status_change
  AFTER UPDATE OF order_status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.batch_hold_on_order_status_change();

-- Any order write first resolves expired holds touching that order.
CREATE OR REPLACE FUNCTION public.batch_hold_expire_on_order_touch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  PERFORM public.resolve_expired_batch_holds_for_order(OLD.id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_batch_hold_expire_on_order_touch ON public.orders;
CREATE TRIGGER trg_batch_hold_expire_on_order_touch
  BEFORE UPDATE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.batch_hold_expire_on_order_touch();

-- Ticket #232: hold-aware atomic acceptance. Mirrors the ready-only acceptance
-- contract (snapshot revalidation, locks, switch, payout snapshots) while
-- allowing ready or preparing-within-5-minutes parcels and creating one
-- fixed five-minute hold.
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

ALTER FUNCTION public.verify_order_pickup_code_v2(UUID, UUID, JSONB)
  RENAME TO verify_order_pickup_code_v2_base;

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

ALTER FUNCTION public.dispatch_order_pickup_v2(UUID, TEXT, JSONB)
  RENAME TO dispatch_order_pickup_v2_base;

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

ALTER FUNCTION public.report_pickup_issue_v2(
  UUID, UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER,
  UUID, TEXT, NUMERIC, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION,
  TIMESTAMPTZ, INTEGER, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  NUMERIC, NUMERIC, BOOLEAN, INTEGER, BOOLEAN, TEXT, TEXT, INTEGER
) RENAME TO report_pickup_issue_v2_base;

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

ALTER FUNCTION public.normalize_invalid_prepickup_batch_v2(UUID, JSONB, BOOLEAN)
  RENAME TO normalize_invalid_prepickup_batch_v2_base;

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

ALTER FUNCTION public.normalize_invalid_prepickup_batch(UUID, JSONB, BOOLEAN)
  RENAME TO normalize_invalid_prepickup_batch_base;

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
