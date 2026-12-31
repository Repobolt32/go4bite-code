-- Ticket #237: delivery location freshness and arrival tolerance enforced
-- against the DB clock inside deliver_order (authoritative, lock-atomic).
-- Owner override with an audited reason keeps its existing bypass; a plain
-- rider delivery (3-arg delegate) must have a <=60s old fix within 200m.
-- Restaurant-neutral: no per-restaurant values.

CREATE OR REPLACE FUNCTION public.deliver_order(
  p_order_id UUID,
  p_rider_id UUID,
  p_rider_earning NUMERIC,
  p_override_reason TEXT,
  p_override_by TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order RECORD;
  v_reason TEXT;
  v_has_valid_override BOOLEAN;
  v_rider RECORD;
  v_rider_lat DOUBLE PRECISION;
  v_rider_lng DOUBLE PRECISION;
  v_order_lat DOUBLE PRECISION;
  v_order_lng DOUBLE PRECISION;
  v_distance_km DOUBLE PRECISION;
BEGIN
  SELECT o.rider_id,
         o.order_status,
         o.pickup_otp_verified_at,
         o.delivery_code_required,
         o.delivery_code_verified_at,
         o.lat,
         o.lng
    INTO v_order
    FROM public.orders o
   WHERE o.id = p_order_id
   FOR UPDATE;

  IF NOT FOUND
     OR v_order.rider_id IS DISTINCT FROM p_rider_id
     OR v_order.order_status IS DISTINCT FROM 'out_for_delivery'
     OR v_order.pickup_otp_verified_at IS NULL THEN
    RAISE EXCEPTION 'Order not found or delivery proof missing';
  END IF;

  v_reason := NULLIF(btrim(COALESCE(p_override_reason, '')), '');
  v_has_valid_override := v_reason IS NOT NULL AND char_length(v_reason) >= 3;

  IF NOT v_has_valid_override THEN
    SELECT * INTO v_rider
      FROM public.riders
     WHERE id = p_rider_id;

    IF NOT FOUND
       OR v_rider.location_updated_at IS NULL
       OR (now() - v_rider.location_updated_at) > INTERVAL '60 seconds'
       OR v_rider.current_location IS NULL
       OR jsonb_typeof(v_rider.current_location -> 'lat') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_rider.current_location -> 'lng') IS DISTINCT FROM 'number'
       OR v_order.lat IS NULL
       OR v_order.lng IS NULL THEN
      RAISE EXCEPTION 'Order not found or delivery proof missing';
    END IF;

    v_rider_lat := (v_rider.current_location ->> 'lat')::DOUBLE PRECISION;
    v_rider_lng := (v_rider.current_location ->> 'lng')::DOUBLE PRECISION;
    v_order_lat := v_order.lat::DOUBLE PRECISION;
    v_order_lng := v_order.lng::DOUBLE PRECISION;

    IF abs(v_rider_lat) > 90 OR abs(v_rider_lng) > 180 THEN
      RAISE EXCEPTION 'Order not found or delivery proof missing';
    END IF;

    v_distance_km := 6371.0 * 2 * asin(sqrt(
      power(sin(radians(v_rider_lat - v_order_lat) / 2), 2) +
      cos(radians(v_order_lat)) * cos(radians(v_rider_lat)) *
      power(sin(radians(v_rider_lng - v_order_lng) / 2), 2)
    ));

    IF v_distance_km > 0.2 THEN
      RAISE EXCEPTION 'Order not found or delivery proof missing';
    END IF;
  END IF;

  IF v_order.delivery_code_required AND v_order.delivery_code_verified_at IS NULL THEN
    IF NOT v_has_valid_override THEN
      RAISE EXCEPTION 'Delivery code required';
    END IF;
  END IF;

  UPDATE public.orders
  SET order_status = 'delivered',
      delivered_at = NOW(),
      rider_earning = p_rider_earning,
      payment_status = CASE
        WHEN payment_method = 'cod' AND payment_status IN ('pending', 'failed') THEN 'paid'
        ELSE payment_status
      END,
      delivery_override_at = CASE
        WHEN v_has_valid_override THEN COALESCE(delivery_override_at, NOW())
        ELSE delivery_override_at
      END,
      delivery_override_reason = CASE
        WHEN v_has_valid_override THEN v_reason
        ELSE delivery_override_reason
      END,
      delivery_override_by = CASE
        WHEN v_has_valid_override THEN NULLIF(btrim(COALESCE(p_override_by, '')), '')
        ELSE delivery_override_by
      END
  WHERE id = p_order_id
    AND rider_id = p_rider_id
    AND order_status = 'out_for_delivery'
    AND pickup_otp_verified_at IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found or delivery proof missing';
  END IF;

  UPDATE public.riders
  SET total_deliveries = total_deliveries + 1,
      total_earnings = total_earnings + p_rider_earning
  WHERE id = p_rider_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Rider not found';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.deliver_order(
  p_order_id UUID,
  p_rider_id UUID,
  p_rider_earning NUMERIC
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.deliver_order(p_order_id, p_rider_id, p_rider_earning, NULL::TEXT, NULL::TEXT);
END;
$$;

REVOKE ALL ON FUNCTION public.deliver_order(UUID, UUID, NUMERIC, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deliver_order(UUID, UUID, NUMERIC, TEXT, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.deliver_order(UUID, UUID, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deliver_order(UUID, UUID, NUMERIC)
  TO service_role;
