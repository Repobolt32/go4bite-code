-- Spec #225B: customer unavailable after arrival.
-- Additive, restaurant-neutral: arrival snapshot on orders, call-attempt log,
-- one customer-unavailable case per order, wait/declaration RPCs and terminal
-- auto-close trigger. All clocks are the database clock (`now()`).

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS customer_arrival_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS customer_arrival_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS customer_arrival_lng DOUBLE PRECISION;

CREATE TABLE IF NOT EXISTS public.customer_unavailable_call_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT customer_unavailable_call_attempts_seq_unique UNIQUE (order_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_customer_unavailable_call_attempts_order
  ON public.customer_unavailable_call_attempts (order_id, sequence);
CREATE INDEX IF NOT EXISTS idx_customer_unavailable_call_attempts_rider
  ON public.customer_unavailable_call_attempts (rider_id);

ALTER TABLE public.customer_unavailable_call_attempts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages customer unavailable call attempts"
  ON public.customer_unavailable_call_attempts;
CREATE POLICY "Service role manages customer unavailable call attempts"
  ON public.customer_unavailable_call_attempts FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
REVOKE ALL ON TABLE public.customer_unavailable_call_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_unavailable_call_attempts TO service_role;

CREATE TABLE IF NOT EXISTS public.customer_unavailable_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES public.orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  restaurant_id UUID,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'declared', 'resolved')),
  outcome TEXT
    CHECK (outcome IS NULL OR outcome IN ('customer_unavailable', 'delivered', 'cancelled')),
  wait_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  wait_expires_at TIMESTAMPTZ NOT NULL,
  declared_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  evidence_object_path TEXT,
  evidence_content_type TEXT,
  evidence_size INTEGER,
  evidence_uploaded_at TIMESTAMPTZ,
  evidence_uploaded_by UUID,
  evidence_purged_at TIMESTAMPTZ,
  dispute_status TEXT NOT NULL DEFAULT 'none'
    CHECK (dispute_status IN ('none', 'open', 'closed')),
  dispute_opened_at TIMESTAMPTZ,
  dispute_closed_at TIMESTAMPTZ,
  refund_amount NUMERIC(10,2),
  return_id UUID REFERENCES public.order_returns(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT customer_unavailable_cases_wait_window
    CHECK (wait_expires_at = wait_started_at + INTERVAL '7 minutes'),
  CONSTRAINT customer_unavailable_cases_evidence_check
    CHECK (
      evidence_object_path IS NULL OR (
        evidence_content_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/avif')
        AND evidence_size IS NOT NULL
        AND evidence_size > 0
        AND evidence_size <= 10485760
        AND evidence_uploaded_at IS NOT NULL
      )
    )
);

CREATE INDEX IF NOT EXISTS idx_customer_unavailable_cases_rider
  ON public.customer_unavailable_cases (rider_id, status);
CREATE INDEX IF NOT EXISTS idx_customer_unavailable_cases_resolved
  ON public.customer_unavailable_cases (resolved_at)
  WHERE evidence_object_path IS NOT NULL;

ALTER TABLE public.customer_unavailable_cases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages customer unavailable cases"
  ON public.customer_unavailable_cases;
CREATE POLICY "Service role manages customer unavailable cases"
  ON public.customer_unavailable_cases FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
REVOKE ALL ON TABLE public.customer_unavailable_cases FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_unavailable_cases TO service_role;

-- Arrival snapshot. Idempotent: a repeat returns the recorded arrival without
-- overwriting it. Location freshness and distance are judged by the DB clock
-- and the stored rider fix; arrival alone never delivers the order.
CREATE OR REPLACE FUNCTION public.record_customer_arrival(
  p_order_id UUID,
  p_rider_id UUID
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  arrival_at TIMESTAMPTZ,
  arrival_lat DOUBLE PRECISION,
  arrival_lng DOUBLE PRECISION
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_rider public.riders%ROWTYPE;
  v_rider_lat DOUBLE PRECISION;
  v_rider_lng DOUBLE PRECISION;
  v_order_lat DOUBLE PRECISION;
  v_order_lng DOUBLE PRECISION;
  v_distance_km DOUBLE PRECISION;
BEGIN
  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.order_status IS DISTINCT FROM 'out_for_delivery' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_out_for_delivery'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.pickup_otp_verified_at IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'pickup_unverified'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_order.customer_arrival_at IS NOT NULL THEN
    RETURN QUERY SELECT
      'ok'::TEXT,
      NULL::TEXT,
      v_order.customer_arrival_at,
      v_order.customer_arrival_lat,
      v_order.customer_arrival_lng;
    RETURN;
  END IF;

  SELECT * INTO v_rider
    FROM public.riders
   WHERE id = p_rider_id;

  IF NOT FOUND
     OR v_rider.location_updated_at IS NULL
     OR (now() - v_rider.location_updated_at) > INTERVAL '60 seconds' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'stale_location'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  IF v_rider.current_location IS NULL
     OR jsonb_typeof(v_rider.current_location -> 'lat') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_rider.current_location -> 'lng') IS DISTINCT FROM 'number'
     OR v_order.lat IS NULL
     OR v_order.lng IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'location_unavailable'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  v_rider_lat := (v_rider.current_location ->> 'lat')::DOUBLE PRECISION;
  v_rider_lng := (v_rider.current_location ->> 'lng')::DOUBLE PRECISION;
  v_order_lat := v_order.lat::DOUBLE PRECISION;
  v_order_lng := v_order.lng::DOUBLE PRECISION;

  v_distance_km := 6371.0 * 2 * asin(sqrt(
    power(sin(radians(v_rider_lat - v_order_lat) / 2), 2) +
    cos(radians(v_order_lat)) * cos(radians(v_rider_lat)) *
    power(sin(radians(v_rider_lng - v_order_lng) / 2), 2)
  ));

  IF v_distance_km > 0.2 THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'outside_tolerance'::TEXT, NULL::TIMESTAMPTZ, NULL::DOUBLE PRECISION, NULL::DOUBLE PRECISION;
    RETURN;
  END IF;

  UPDATE public.orders
     SET customer_arrival_at = now(),
         customer_arrival_lat = v_rider_lat,
         customer_arrival_lng = v_rider_lng
   WHERE id = p_order_id
   RETURNING customer_arrival_at, customer_arrival_lat, customer_arrival_lng
   INTO v_order.customer_arrival_at, v_order.customer_arrival_lat, v_order.customer_arrival_lng;

  RETURN QUERY SELECT
    'ok'::TEXT,
    NULL::TEXT,
    v_order.customer_arrival_at,
    v_order.customer_arrival_lat,
    v_order.customer_arrival_lng;
END;
$$;

REVOKE ALL ON FUNCTION public.record_customer_arrival(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_customer_arrival(UUID, UUID) TO service_role;

-- Call-intent log. Each tap records (order, rider, DB timestamp, sequence)
-- only; no telephony action happens here.
CREATE OR REPLACE FUNCTION public.record_customer_call_attempt(
  p_order_id UUID,
  p_rider_id UUID
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  attempt_id UUID,
  sequence INTEGER,
  attempted_at TIMESTAMPTZ,
  attempt_count INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_sequence INTEGER;
  v_attempt_id UUID;
  v_attempted_at TIMESTAMPTZ;
  v_count INTEGER;
BEGIN
  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, 0::INTEGER;
    RETURN;
  END IF;

  IF v_order.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, 0::INTEGER;
    RETURN;
  END IF;

  IF v_order.order_status IS DISTINCT FROM 'out_for_delivery' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_out_for_delivery'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, 0::INTEGER;
    RETURN;
  END IF;

  IF v_order.pickup_otp_verified_at IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'pickup_unverified'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, 0::INTEGER;
    RETURN;
  END IF;

  SELECT COALESCE(MAX(a.sequence), 0) + 1
    INTO v_sequence
    FROM public.customer_unavailable_call_attempts a
   WHERE a.order_id = p_order_id;

  INSERT INTO public.customer_unavailable_call_attempts AS a (order_id, rider_id, sequence, attempted_at)
  VALUES (p_order_id, p_rider_id, v_sequence, now())
  RETURNING a.id, a.attempted_at INTO v_attempt_id, v_attempted_at;

  SELECT count(*)::INTEGER INTO v_count
    FROM public.customer_unavailable_call_attempts a
   WHERE a.order_id = p_order_id
     AND a.rider_id = p_rider_id;

  RETURN QUERY SELECT 'recorded'::TEXT, NULL::TEXT, v_attempt_id, v_sequence, v_attempted_at, v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.record_customer_call_attempt(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_customer_call_attempt(UUID, UUID) TO service_role;

-- Start the 7-minute wait. One case per order; repeat calls return the
-- existing case and never restart the timer. Enqueues the urgent alert row
-- regardless of consent so failures/skips surface to the rider and owner;
-- the outbox worker enforces consent and template configuration.
CREATE OR REPLACE FUNCTION public.start_customer_unavailable_wait(
  p_order_id UUID,
  p_rider_id UUID
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  case_id UUID,
  status TEXT,
  outcome TEXT,
  wait_started_at TIMESTAMPTZ,
  wait_expires_at TIMESTAMPTZ,
  declared_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  alert_outbox_id UUID,
  alert_status TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_case public.customer_unavailable_cases%ROWTYPE;
  v_attempts INTEGER;
  v_outbox public.whatsapp_outbox%ROWTYPE;
BEGIN
  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_order.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_order.order_status IS DISTINCT FROM 'out_for_delivery' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_out_for_delivery'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_order.pickup_otp_verified_at IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'pickup_unverified'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  SELECT * INTO v_case
    FROM public.customer_unavailable_cases c
   WHERE c.order_id = p_order_id
   FOR UPDATE;

  IF FOUND THEN
    SELECT * INTO v_outbox
      FROM public.whatsapp_outbox o
     WHERE o.order_id = p_order_id
       AND o.event_type = 'customer_unavailable_alert'
     LIMIT 1;
    RETURN QUERY SELECT
      'existing'::TEXT,
      NULL::TEXT,
      v_case.id,
      v_case.status,
      v_case.outcome,
      v_case.wait_started_at,
      v_case.wait_expires_at,
      v_case.declared_at,
      v_case.resolved_at,
      v_outbox.id,
      v_outbox.status;
    RETURN;
  END IF;

  IF v_order.customer_arrival_at IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'arrival_required'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER INTO v_attempts
    FROM public.customer_unavailable_call_attempts a
   WHERE a.order_id = p_order_id
     AND a.rider_id = p_rider_id;

  IF v_attempts < 1 THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'attempt_required'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  INSERT INTO public.customer_unavailable_cases (
    order_id, rider_id, restaurant_id, status,
    wait_started_at, wait_expires_at
  ) VALUES (
    p_order_id, p_rider_id, v_order.restaurant_id, 'active',
    now(), now() + INTERVAL '7 minutes'
  )
  RETURNING * INTO v_case;

  INSERT INTO public.whatsapp_outbox (order_id, event_type, status, next_attempt_at)
  VALUES (p_order_id, 'customer_unavailable_alert', 'pending', now())
  ON CONFLICT (order_id, event_type) DO NOTHING;

  SELECT * INTO v_outbox
    FROM public.whatsapp_outbox o
   WHERE o.order_id = p_order_id
     AND o.event_type = 'customer_unavailable_alert'
   LIMIT 1;

  RETURN QUERY SELECT
    'started'::TEXT,
    NULL::TEXT,
    v_case.id,
    v_case.status,
    v_case.outcome,
    v_case.wait_started_at,
    v_case.wait_expires_at,
    v_case.declared_at,
    v_case.resolved_at,
    v_outbox.id,
    v_outbox.status;
END;
$$;

REVOKE ALL ON FUNCTION public.start_customer_unavailable_wait(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_customer_unavailable_wait(UUID, UUID) TO service_role;

-- Terminal outcomes (delivered or any cancelled source) close an active case
-- as resolved without a declaration. Declared cases are already non-active, so
-- the declaration transaction never gets clobbered by its own order update.
CREATE OR REPLACE FUNCTION public.close_customer_unavailable_case_on_terminal()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.order_status IN ('delivered', 'cancelled')
     AND (TG_OP = 'UPDATE' AND OLD.order_status IS DISTINCT FROM NEW.order_status) THEN
    UPDATE public.customer_unavailable_cases
       SET status = 'resolved',
           outcome = CASE WHEN NEW.order_status = 'delivered' THEN 'delivered' ELSE 'cancelled' END,
           resolved_at = now(),
           updated_at = now()
     WHERE order_id = NEW.id
       AND status = 'active';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.close_customer_unavailable_case_on_terminal() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_close_customer_unavailable_case_on_terminal ON public.orders;
CREATE TRIGGER trg_close_customer_unavailable_case_on_terminal
  AFTER UPDATE OF order_status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.close_customer_unavailable_case_on_terminal();

-- Atomic declaration. Reuses the stage-3 money rules: order cancellation with
-- cancelled_by='customer_unreachable', refund entitlement (fee + delivery kept,
-- remainder refunded), rider payout stripped to base (legacy fallback honoured),
-- pending food return with return-leg pay, and the case marked declared. The
-- existing rider_earnings capture trigger records the financial facts from the
-- same order update; the existing return trigger records the return leg once
-- handback completes. Any failure rolls back the whole transaction.
CREATE OR REPLACE FUNCTION public.declare_customer_unavailable(
  p_order_id UUID,
  p_rider_id UUID,
  p_cancellation_fee NUMERIC,
  p_return_leg_earning NUMERIC
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  order_id UUID,
  case_id UUID,
  case_status TEXT,
  outcome TEXT,
  declared_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  refund_amount NUMERIC,
  payment_method TEXT,
  payment_status TEXT,
  cancelled_by TEXT,
  cancellation_stage INTEGER,
  return_id UUID,
  return_leg_earning NUMERIC,
  rider_earning NUMERIC,
  rider_base_pay NUMERIC,
  rider_return_pay NUMERIC,
  rider_peak_pay NUMERIC,
  batch_id UUID,
  should_refund BOOLEAN,
  should_dissolve_batch BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_case public.customer_unavailable_cases%ROWTYPE;
  v_attempts INTEGER;
  v_stop1_status TEXT;
  v_stop1_count INTEGER;
  v_total NUMERIC;
  v_fee NUMERIC;
  v_after_fee NUMERIC;
  v_delivery NUMERIC;
  v_kept_delivery NUMERIC;
  v_refund NUMERIC;
  v_return_earning NUMERIC;
  v_new_earning NUMERIC;
  v_online BOOLEAN;
  v_captured BOOLEAN;
  v_new_payment_status TEXT;
  v_should_refund BOOLEAN;
  v_return_id UUID;
  v_declared_at TIMESTAMPTZ;
  v_resolved_at TIMESTAMPTZ;
  v_existing_return public.order_returns%ROWTYPE;
BEGIN
  SELECT * INTO v_order
    FROM public.orders o
   WHERE o.id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, p_order_id, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::NUMERIC, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::UUID, false, false;
    RETURN;
  END IF;

  IF v_order.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, p_order_id, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::NUMERIC, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::UUID, false, false;
    RETURN;
  END IF;

  SELECT * INTO v_case
    FROM public.customer_unavailable_cases c
   WHERE c.order_id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'no_case'::TEXT, p_order_id, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::NUMERIC, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::NUMERIC, NULL::UUID, false, false;
    RETURN;
  END IF;

  IF v_case.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  -- Retry-safe: return the saved declaration result without re-applying money.
  IF v_case.status = 'declared'
     AND v_order.order_status = 'cancelled'
     AND v_order.cancelled_by = 'customer_unreachable' THEN
    SELECT * INTO v_existing_return
      FROM public.order_returns r
     WHERE r.order_id = p_order_id
     LIMIT 1;
    RETURN QUERY SELECT
      'already_declared'::TEXT,
      NULL::TEXT,
      p_order_id,
      v_case.id,
      v_case.status,
      v_case.outcome,
      v_case.declared_at,
      v_case.resolved_at,
      v_case.refund_amount,
      v_order.payment_method::TEXT,
      v_order.payment_status::TEXT,
      v_order.cancelled_by,
      v_order.cancellation_stage::INTEGER,
      COALESCE(v_case.return_id, v_existing_return.id),
      v_existing_return.return_leg_earning,
      v_order.rider_earning,
      v_order.rider_base_pay,
      v_order.rider_return_pay,
      v_order.rider_peak_pay,
      v_order.batch_id,
      false,
      v_order.batch_id IS NOT NULL;
    RETURN;
  END IF;

  IF v_case.status = 'declared' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'already_declared'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  IF v_order.order_status IS DISTINCT FROM 'out_for_delivery' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'order_not_active'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  IF v_order.pickup_otp_verified_at IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'pickup_unverified'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  IF v_order.customer_arrival_at IS NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'arrival_required'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  IF v_case.status IS DISTINCT FROM 'active' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'case_not_active'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  IF now() < v_case.wait_expires_at THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'wait_not_elapsed'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER INTO v_attempts
    FROM public.customer_unavailable_call_attempts a
   WHERE a.order_id = p_order_id
     AND a.rider_id = p_rider_id;

  IF v_attempts < 2 THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'attempts_required'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  IF v_case.evidence_object_path IS NULL OR v_case.evidence_purged_at IS NOT NULL THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'evidence_required'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
    RETURN;
  END IF;

  -- Batched parcels are independent; stop 2 may not be declared while stop 1
  -- is still active (stop 1 delivered or cancelled releases it).
  IF v_order.batch_id IS NOT NULL AND v_order.batch_index = 2 THEN
    SELECT count(*)::INTEGER INTO v_stop1_count
      FROM public.orders s
     WHERE s.batch_id = v_order.batch_id
       AND s.batch_index = 1;

    IF v_stop1_count > 1 THEN
      RETURN QUERY SELECT 'refused'::TEXT, 'batch_conflict'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
      RETURN;
    END IF;

    SELECT s.order_status INTO v_stop1_status
      FROM public.orders s
     WHERE s.batch_id = v_order.batch_id
       AND s.batch_index = 1
     LIMIT 1;

    IF FOUND AND v_stop1_status NOT IN ('delivered', 'cancelled') THEN
      RETURN QUERY SELECT 'refused'::TEXT, 'stop_1_active'::TEXT, p_order_id, v_case.id, v_case.status, v_case.outcome, v_case.declared_at, v_case.resolved_at, v_case.refund_amount, v_order.payment_method::TEXT, v_order.payment_status::TEXT, v_order.cancelled_by, v_order.cancellation_stage::INTEGER, v_case.return_id, NULL::NUMERIC, v_order.rider_earning, v_order.rider_base_pay, v_order.rider_return_pay, v_order.rider_peak_pay, v_order.batch_id, false, false;
      RETURN;
    END IF;
  END IF;

  -- Stage-3 refund entitlement: cancellation fee + delivery charge retained,
  -- remainder refunded gross (existing stage-3 rule).
  v_total := round(greatest(0, COALESCE(v_order.total_amount, 0)), 2);
  v_fee := least(round(greatest(0, COALESCE(p_cancellation_fee, 0)), 2), v_total);
  v_after_fee := greatest(0, v_total - v_fee);
  v_delivery := round(greatest(0, COALESCE(v_order.delivery_fee, 0)), 2);
  v_kept_delivery := least(v_delivery, v_after_fee);
  v_refund := greatest(0, round(v_after_fee - v_kept_delivery, 2));
  v_return_earning := greatest(0, round(COALESCE(p_return_leg_earning, 0), 2));

  -- Stage-3 payout adjustment (mirrors stripReturnPayOnCancel, including the
  -- legacy fallback where stored rider_earning is treated as base).
  IF v_order.rider_base_pay IS NOT NULL THEN
    v_new_earning := v_order.rider_base_pay;
  ELSIF v_order.rider_earning IS NOT NULL THEN
    v_new_earning := v_order.rider_earning;
  ELSE
    v_new_earning := NULL;
  END IF;

  v_online := COALESCE(v_order.payment_method, '') <> '' AND v_order.payment_method <> 'cod';
  v_captured := v_order.payment_status IN ('paid', 'requires_refund')
    OR (v_order.payment_status = 'pending' AND v_order.razorpay_payment_id IS NOT NULL);
  v_new_payment_status := v_order.payment_status;
  v_should_refund := false;
  IF v_online AND v_refund > 0 AND v_captured THEN
    v_new_payment_status := 'requires_refund';
    v_should_refund := true;
  END IF;

  -- Return record: return clock starts at declaration (created_at = now()).
  INSERT INTO public.order_returns (
    order_id, rider_id, batch_id, status, return_leg_earning, restaurant_id
  ) VALUES (
    p_order_id, p_rider_id, v_order.batch_id, 'pending', v_return_earning, v_order.restaurant_id
  )
  RETURNING id, created_at INTO v_return_id, v_declared_at;

  v_resolved_at := now();

  UPDATE public.customer_unavailable_cases
     SET status = 'declared',
         outcome = 'customer_unavailable',
         declared_at = v_declared_at,
         resolved_at = v_resolved_at,
         refund_amount = v_refund,
         return_id = v_return_id,
         updated_at = now()
   WHERE id = v_case.id;

  UPDATE public.orders
     SET order_status = 'cancelled',
         cancelled_by = 'customer_unreachable',
         cancel_reason = 'Customer unavailable after arrival',
         delivered_at = NULL,
         cancellation_stage = 3,
         cancellation_refund_amount = v_refund,
         payment_status = v_new_payment_status,
         rider_earning = v_new_earning,
         rider_return_pay = 0,
         rider_peak_pay = 0,
         updated_at = now()
   WHERE id = p_order_id;

  RETURN QUERY SELECT
    'declared'::TEXT,
    NULL::TEXT,
    p_order_id,
    v_case.id,
    'declared'::TEXT,
    'customer_unavailable'::TEXT,
    v_declared_at,
    v_resolved_at,
    v_refund,
    v_order.payment_method::TEXT,
    v_new_payment_status::TEXT,
    'customer_unreachable'::TEXT,
    3,
    v_return_id,
    v_return_earning,
    v_new_earning,
    v_order.rider_base_pay,
    0::NUMERIC,
    0::NUMERIC,
    v_order.batch_id,
    v_should_refund,
    v_order.batch_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.declare_customer_unavailable(UUID, UUID, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.declare_customer_unavailable(UUID, UUID, NUMERIC, NUMERIC)
  TO service_role;

-- Owner dispute open/close. Closing restarts the 7-day evidence clock from the
-- closure instant; closing twice is idempotent and never resets that instant.
CREATE OR REPLACE FUNCTION public.set_customer_unavailable_dispute(
  p_order_id UUID,
  p_open BOOLEAN
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  case_id UUID,
  dispute_status TEXT,
  dispute_opened_at TIMESTAMPTZ,
  dispute_closed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_case public.customer_unavailable_cases%ROWTYPE;
BEGIN
  SELECT * INTO v_case
    FROM public.customer_unavailable_cases c
   WHERE c.order_id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, NULL::UUID, NULL::TEXT, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF p_open THEN
    IF v_case.dispute_status = 'open' THEN
      RETURN QUERY SELECT 'existing'::TEXT, NULL::TEXT, v_case.id, v_case.dispute_status, v_case.dispute_opened_at, v_case.dispute_closed_at;
      RETURN;
    END IF;

    UPDATE public.customer_unavailable_cases
       SET dispute_status = 'open',
           dispute_opened_at = now(),
           dispute_closed_at = NULL,
           updated_at = now()
     WHERE id = v_case.id
     RETURNING * INTO v_case;

    RETURN QUERY SELECT 'opened'::TEXT, NULL::TEXT, v_case.id, v_case.dispute_status, v_case.dispute_opened_at, v_case.dispute_closed_at;
    RETURN;
  END IF;

  IF v_case.dispute_status = 'closed' THEN
    RETURN QUERY SELECT 'existing'::TEXT, NULL::TEXT, v_case.id, v_case.dispute_status, v_case.dispute_opened_at, v_case.dispute_closed_at;
    RETURN;
  END IF;

  IF v_case.dispute_status <> 'open' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'dispute_not_open'::TEXT, v_case.id, v_case.dispute_status, v_case.dispute_opened_at, v_case.dispute_closed_at;
    RETURN;
  END IF;

  UPDATE public.customer_unavailable_cases
     SET dispute_status = 'closed',
         dispute_closed_at = now(),
         updated_at = now()
   WHERE id = v_case.id
   RETURNING * INTO v_case;

  RETURN QUERY SELECT 'closed'::TEXT, NULL::TEXT, v_case.id, v_case.dispute_status, v_case.dispute_opened_at, v_case.dispute_closed_at;
END;
$$;

REVOKE ALL ON FUNCTION public.set_customer_unavailable_dispute(UUID, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_customer_unavailable_dispute(UUID, BOOLEAN)
  TO service_role;
