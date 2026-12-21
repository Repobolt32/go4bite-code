-- Ticket #180 (Spec #176): Peak pay settings, placement freeze, and trip rules.
-- Additive & restaurant-neutral: adds peak_pay_enabled, peak_pay_start,
-- peak_pay_end, and peak_pay_amount to app_settings; adds rider_peak_pay to
-- orders; and updates create_order_with_items to persist rider_peak_pay
-- atomically alongside rider_earning, rider_base_pay, and rider_return_pay.

ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS peak_pay_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS peak_pay_start TEXT,
  ADD COLUMN IF NOT EXISTS peak_pay_end TEXT,
  ADD COLUMN IF NOT EXISTS peak_pay_amount INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_app_settings_peak_pay'
  ) THEN
    ALTER TABLE public.app_settings
      ADD CONSTRAINT chk_app_settings_peak_pay CHECK (
        peak_pay_amount >= 0
        AND peak_pay_amount <= 1000
        AND (
          (peak_pay_start IS NULL AND peak_pay_end IS NULL)
          OR (
            peak_pay_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
            AND peak_pay_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
            AND peak_pay_start < peak_pay_end
          )
        )
        AND (
          NOT peak_pay_enabled
          OR (
            peak_pay_amount >= 1
            AND peak_pay_start IS NOT NULL
            AND peak_pay_end IS NOT NULL
            AND peak_pay_start < peak_pay_end
          )
        )
      );
  END IF;
END $$;

COMMENT ON COLUMN public.app_settings.peak_pay_enabled IS 'Whether riders earn a fixed per-order peak bonus for orders placed inside the daily IST peak window (default false)';
COMMENT ON COLUMN public.app_settings.peak_pay_start IS 'Daily recurring IST peak window start time in 24-hour HH:MM format (inclusive), nullable when unconfigured';
COMMENT ON COLUMN public.app_settings.peak_pay_end IS 'Daily recurring IST peak window end time in 24-hour HH:MM format (exclusive, strictly after peak_pay_start), nullable when unconfigured';
COMMENT ON COLUMN public.app_settings.peak_pay_amount IS 'Whole-rupee fixed peak pay bonus per order, 0..1000 (1..1000 when peak_pay_enabled = true, default 0)';

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS rider_peak_pay NUMERIC(10,2);

COMMENT ON COLUMN public.orders.rider_peak_pay IS 'Frozen peak pay component of rider trip payout at order placement (zeroed on post-pickup cancellation)';

-- Persist trip payout total and breakdown (base, return, peak) atomically on order creation.
CREATE OR REPLACE FUNCTION public.create_order_with_items(
  p_order JSONB,
  p_items JSONB
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id UUID;
  v_idempotency_key TEXT;
  v_line_sum NUMERIC;
  v_delivery_fee NUMERIC;
  v_discount NUMERIC;
  v_tax NUMERIC;
  v_tax_rate NUMERIC;
  v_expected NUMERIC;
  v_idx INTEGER;
  v_snapshot_price NUMERIC;
  v_line_price NUMERIC;
  v_snapshot_qty INTEGER;
  v_line_qty INTEGER;
BEGIN
  v_idempotency_key := p_order->>'idempotency_key';

  -- Fast path: return existing order if idempotency_key matched
  IF v_idempotency_key IS NOT NULL AND v_idempotency_key <> '' THEN
    SELECT id INTO v_order_id
    FROM public.orders
    WHERE idempotency_key = v_idempotency_key;

    IF v_order_id IS NOT NULL THEN
      RETURN v_order_id;
    END IF;
  END IF;

  -- HUNT-004: server-side line total from the authoritative item payload.
  SELECT COALESCE(
    SUM((item->>'price_at_order')::numeric * COALESCE((item->>'quantity')::int, 1)),
    0
  )
  INTO v_line_sum
  FROM jsonb_array_elements(p_items) AS item;

  -- DBI-004: the display snapshot stored on the order must describe the same
  -- lines that produce order_items and total_amount.
  IF jsonb_typeof(p_order->'items') = 'array' THEN
    IF jsonb_array_length(p_order->'items') <> jsonb_array_length(p_items) THEN
      RAISE EXCEPTION 'create_order_with_items: order items do not match item lines (length % vs %)',
        jsonb_array_length(p_order->'items'), jsonb_array_length(p_items);
    END IF;

    FOR v_idx IN 0 .. jsonb_array_length(p_items) - 1 LOOP
      v_snapshot_price := COALESCE((p_order->'items'->v_idx->>'price')::numeric, 0);
      v_line_price := COALESCE((p_items->v_idx->>'price_at_order')::numeric, 0);
      v_snapshot_qty := COALESCE((p_order->'items'->v_idx->>'quantity')::int, 1);
      v_line_qty := COALESCE((p_items->v_idx->>'quantity')::int, 1);

      IF v_snapshot_price <> v_line_price OR v_snapshot_qty <> v_line_qty THEN
        RAISE EXCEPTION 'create_order_with_items: order items do not match item lines at index %', v_idx;
      END IF;
    END LOOP;
  END IF;

  v_delivery_fee := COALESCE((p_order->>'delivery_fee')::numeric, 0);
  v_discount := COALESCE((p_order->>'discount_amount')::numeric, 0);
  v_tax := COALESCE((p_order->>'tax_amount')::numeric, 0);
  v_tax_rate := COALESCE((p_order->>'tax_rate')::numeric, 0);
  v_expected := v_line_sum + v_delivery_fee - v_discount + v_tax;

  IF v_expected < 0 THEN
    RAISE EXCEPTION 'create_order_with_items: computed total_amount is negative (%)', v_expected;
  END IF;

  BEGIN
    INSERT INTO public.orders (
      id, customer_name, customer_phone, delivery_address, items,
      total_amount, tax_amount, tax_rate, payment_method, payment_status, order_status, lat, lng,
      distance_km, duration_seconds, discount_amount, delivery_fee, rider_earning,
      rider_base_pay, rider_return_pay, rider_peak_pay, applied_offers,
      idempotency_key, restaurant_id,
      delivery_code_required, delivery_code_hash, delivery_code_encrypted,
      whatsapp_opt_in, whatsapp_opt_in_at
    )
    SELECT
      COALESCE(NULLIF(p_order->>'id', '')::UUID, gen_random_uuid()),
      p_order->>'customer_name', p_order->>'customer_phone',
      p_order->>'delivery_address', (p_order->'items')::jsonb,
      v_expected, v_tax, v_tax_rate, p_order->>'payment_method',
      p_order->>'payment_status', p_order->>'order_status',
      (p_order->>'lat')::float, (p_order->>'lng')::float,
      CASE
        WHEN p_order->>'distance_km' IS NOT NULL THEN (p_order->>'distance_km')::numeric
        ELSE NULL
      END,
      CASE
        WHEN p_order->>'duration_seconds' IS NOT NULL THEN (p_order->>'duration_seconds')::integer
        ELSE NULL
      END,
      CASE
        WHEN p_order->>'discount_amount' IS NOT NULL THEN (p_order->>'discount_amount')::numeric
        ELSE 0
      END,
      CASE
        WHEN p_order->>'delivery_fee' IS NOT NULL THEN (p_order->>'delivery_fee')::numeric
        ELSE 0
      END,
      CASE
        WHEN NULLIF(p_order->>'rider_earning', '') IS NOT NULL THEN (p_order->>'rider_earning')::numeric
        ELSE NULL
      END,
      CASE
        WHEN NULLIF(p_order->>'rider_base_pay', '') IS NOT NULL THEN (p_order->>'rider_base_pay')::numeric
        ELSE NULL
      END,
      CASE
        WHEN NULLIF(p_order->>'rider_return_pay', '') IS NOT NULL THEN (p_order->>'rider_return_pay')::numeric
        ELSE NULL
      END,
      CASE
        WHEN NULLIF(p_order->>'rider_peak_pay', '') IS NOT NULL THEN (p_order->>'rider_peak_pay')::numeric
        ELSE NULL
      END,
      CASE
        WHEN p_order->'applied_offers' IS NOT NULL THEN (p_order->'applied_offers')::jsonb
        ELSE NULL
      END,
      NULLIF(v_idempotency_key, ''),
      NULLIF((p_order->>'restaurant_id'), '')::uuid,
      COALESCE((p_order->>'delivery_code_required')::boolean, false),
      NULLIF(p_order->>'delivery_code_hash', ''),
      NULLIF(p_order->>'delivery_code_encrypted', ''),
      COALESCE((p_order->>'whatsapp_opt_in')::boolean, false),
      CASE WHEN (p_order->>'whatsapp_opt_in')::boolean = true THEN now() ELSE NULL END
    RETURNING id INTO v_order_id;
  EXCEPTION WHEN unique_violation THEN
    IF v_idempotency_key IS NOT NULL AND v_idempotency_key <> '' THEN
      SELECT id INTO v_order_id
      FROM public.orders
      WHERE idempotency_key = v_idempotency_key;
      IF v_order_id IS NOT NULL THEN
        RETURN v_order_id;
      END IF;
    END IF;
    RAISE;
  END;

  INSERT INTO public.order_items (order_id, menu_item_id, price_at_order, quantity)
  SELECT v_order_id,
         CASE
           WHEN (item->>'menu_item_id') IS NOT NULL AND (item->>'menu_item_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           THEN (item->>'menu_item_id')::uuid
           ELSE NULL
         END,
         (item->>'price_at_order')::numeric,
         (item->>'quantity')::int
  FROM jsonb_array_elements(p_items) AS item;

  RETURN v_order_id;
END;
$$;

ALTER FUNCTION public.create_order_with_items(jsonb, jsonb)
  SET search_path = public;

REVOKE ALL ON FUNCTION public.create_order_with_items(jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_order_with_items(jsonb, jsonb)
  TO service_role;
