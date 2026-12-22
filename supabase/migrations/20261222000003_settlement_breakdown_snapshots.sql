-- Ticket #181 (Spec #176): Owner settlement breakdown columns and settlement history snapshots.
-- Additive & restaurant-neutral: adds delivered_base_pay, delivered_return_pay,
-- and delivered_peak_pay snapshot columns to rider_settlements, and updates
-- settle_rider_week_with_penalties to accept and persist them while keeping
-- all ADR 0002 penalty, debt carry-forward, and cash-paid math unchanged.

ALTER TABLE public.rider_settlements
  ADD COLUMN IF NOT EXISTS delivered_base_pay NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivered_return_pay NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivered_peak_pay NUMERIC(10,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.rider_settlements.delivered_base_pay IS 'Snapshotted sum of delivered-order base pay in this settled week';
COMMENT ON COLUMN public.rider_settlements.delivered_return_pay IS 'Snapshotted sum of delivered-order return pay in this settled week';
COMMENT ON COLUMN public.rider_settlements.delivered_peak_pay IS 'Snapshotted sum of delivered-order peak pay in this settled week';

DROP FUNCTION IF EXISTS public.settle_rider_week_with_penalties(uuid, date, date, integer, numeric, numeric, text);

CREATE OR REPLACE FUNCTION public.settle_rider_week_with_penalties(
  p_rider_id UUID,
  p_week_start DATE,
  p_week_end DATE,
  p_total_deliveries INTEGER,
  p_total_earnings NUMERIC,
  p_total_bonus NUMERIC,
  p_notes TEXT,
  p_delivered_base_pay NUMERIC DEFAULT 0,
  p_delivered_return_pay NUMERIC DEFAULT 0,
  p_delivered_peak_pay NUMERIC DEFAULT 0
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_current_debt NUMERIC := 0;
  v_prev_id UUID;
  v_prev_paid NUMERIC := 0;
  v_prev_gross NUMERIC := 0;
  v_prev_penalties NUMERIC := 0;
  v_base_debt NUMERIC := 0;
  v_new_penalties NUMERIC := 0;
  v_gross NUMERIC;
  v_base_pay NUMERIC;
  v_return_pay NUMERIC;
  v_peak_pay NUMERIC;
  v_net NUMERIC;
  v_paid NUMERIC;
  v_debt NUMERIC;
  v_delta NUMERIC;
  v_settlement_id UUID;
  v_ids UUID[] := '{}';
  v_row RECORD;
  v_has_prev BOOLEAN := FALSE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_rider_id::text || '|' || p_week_start::text));

  SELECT COALESCE(outstanding_penalty_debt, 0)
    INTO v_current_debt
    FROM public.riders
   WHERE id = p_rider_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settle_rider_week_with_penalties: rider not found';
  END IF;

  SELECT id, total_amount, total_earnings
    INTO v_prev_id, v_prev_paid, v_prev_gross
    FROM public.rider_settlements
   WHERE rider_id = p_rider_id AND week_start = p_week_start
     FOR UPDATE;
  v_has_prev := FOUND;

  IF v_has_prev THEN
    SELECT COALESCE(SUM(penalty_amount), 0)
      INTO v_prev_penalties
      FROM public.order_returns
     WHERE penalty_applied_settlement_id = v_prev_id;
    -- Reconstruct the debt that existed before this week was settled, so a
    -- retry/re-settle reproduces the same net instead of charging it twice.
    -- This may legitimately be negative once later settlements absorbed this
    -- week's shortfall; do not clamp it.
    v_base_debt := v_prev_gross - v_prev_penalties - v_prev_paid + v_current_debt;
  ELSE
    v_base_debt := v_current_debt;
  END IF;

  -- Penalties are not week-scoped: every penalty not yet applied is deducted
  -- in the rider's next settlement, however old it is.
  FOR v_row IN
    SELECT id, penalty_amount
      FROM public.order_returns
     WHERE rider_id = p_rider_id
       AND penalty_amount > 0
       AND penalty_applied_at IS NULL
     ORDER BY id
       FOR UPDATE
  LOOP
    v_new_penalties := v_new_penalties + v_row.penalty_amount;
    v_ids := array_append(v_ids, v_row.id);
  END LOOP;

  v_gross := GREATEST(0, COALESCE(p_total_earnings, 0));
  v_base_pay := GREATEST(0, COALESCE(p_delivered_base_pay, 0));
  v_return_pay := GREATEST(0, COALESCE(p_delivered_return_pay, 0));
  v_peak_pay := GREATEST(0, COALESCE(p_delivered_peak_pay, 0));
  v_net := v_gross - v_base_debt - v_prev_penalties - v_new_penalties;
  v_paid := GREATEST(0, v_net);
  v_debt := GREATEST(0, -v_net);

  IF v_has_prev THEN
    v_settlement_id := v_prev_id;
    v_delta := v_paid - v_prev_paid;
    UPDATE public.rider_settlements
       SET week_end = p_week_end,
           total_deliveries = COALESCE(p_total_deliveries, 0),
           total_earnings = v_gross,
           total_bonus = COALESCE(p_total_bonus, 0),
           total_amount = v_paid,
           delivered_base_pay = v_base_pay,
           delivered_return_pay = v_return_pay,
           delivered_peak_pay = v_peak_pay,
           notes = p_notes,
           settled_at = now()
     WHERE id = v_settlement_id;
  ELSE
    v_delta := v_paid;
    INSERT INTO public.rider_settlements
      (rider_id, week_start, week_end, total_deliveries, total_earnings,
       total_bonus, total_amount, delivered_base_pay, delivered_return_pay,
       delivered_peak_pay, notes, settled_at)
    VALUES
      (p_rider_id, p_week_start, p_week_end, COALESCE(p_total_deliveries, 0), v_gross,
       COALESCE(p_total_bonus, 0), v_paid, v_base_pay, v_return_pay,
       v_peak_pay, p_notes, now())
    RETURNING id INTO v_settlement_id;
  END IF;

  IF array_length(v_ids, 1) IS NOT NULL THEN
    UPDATE public.order_returns
       SET penalty_applied_at = now(),
           penalty_applied_settlement_id = v_settlement_id
     WHERE id = ANY(v_ids);
  END IF;

  IF v_delta <> 0 THEN
    UPDATE public.riders
       SET total_settled = COALESCE(total_settled, 0) + v_delta
     WHERE id = p_rider_id;
  END IF;

  UPDATE public.riders
     SET outstanding_penalty_debt = v_debt
   WHERE id = p_rider_id;

  RETURN jsonb_build_object(
    'total_amount', v_paid,
    'total_earnings', v_gross,
    'delivered_base_pay', v_base_pay,
    'delivered_return_pay', v_return_pay,
    'delivered_peak_pay', v_peak_pay,
    'penalty_total', v_new_penalties,
    'outstanding_penalty_debt', v_debt
  );
END;
$$;

ALTER FUNCTION public.settle_rider_week_with_penalties(uuid, date, date, integer, numeric, numeric, text, numeric, numeric, numeric)
  SET search_path = public;

REVOKE ALL ON FUNCTION public.settle_rider_week_with_penalties(uuid, date, date, integer, numeric, numeric, text, numeric, numeric, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_rider_week_with_penalties(uuid, date, date, integer, numeric, numeric, text, numeric, numeric, numeric)
  TO service_role;
