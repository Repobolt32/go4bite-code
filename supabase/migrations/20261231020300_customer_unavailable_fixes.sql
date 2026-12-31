-- Spec #225B: qualify the INSERT RETURNING columns in record_customer_call_attempt
-- so the PL/pgSQL OUT parameter `attempted_at` cannot be ambiguous with the
-- table column. Replaces the function body from 20261231020000.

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

  INSERT INTO public.customer_unavailable_call_attempts (order_id, rider_id, sequence, attempted_at)
  VALUES (p_order_id, p_rider_id, v_sequence, now())
  RETURNING id, attempted_at INTO v_attempt_id, v_attempted_at;

  SELECT count(*)::INTEGER INTO v_count
    FROM public.customer_unavailable_call_attempts a
   WHERE a.order_id = p_order_id
     AND a.rider_id = p_rider_id;

  RETURN QUERY SELECT 'recorded'::TEXT, NULL::TEXT, v_attempt_id, v_sequence, v_attempted_at, v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.record_customer_call_attempt(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_customer_call_attempt(UUID, UUID) TO service_role;
