-- Spec #219 Phase 1 (ticket #224): additive, repeatable legacy settlement cutover.
-- Restaurant-neutral and non-destructive. Preserves legacy orders, settlements,
-- applied deduction links and opening debt; backfills immutable earning facts,
-- mirrors reconcilable legacy settlements as historical (origin=legacy_cutover)
-- requests + recorded payments + allocations, retires the legacy weekly overwrite
-- RPC for riders covered by the ledger, and exposes reconciliation variances.

-- ── Cutover audit log ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.rider_settlement_cutover_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  rider_scope UUID[],
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  discrepancy_count INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE public.rider_settlement_cutover_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages rider_settlement_cutover_runs" ON public.rider_settlement_cutover_runs;
CREATE POLICY "Service role manages rider_settlement_cutover_runs"
  ON public.rider_settlement_cutover_runs FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

REVOKE ALL ON TABLE public.rider_settlement_cutover_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rider_settlement_cutover_runs TO service_role;

-- ── One active payment authority: legacy weekly overwrite retired for ledger riders ──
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

  -- Cutover / ledger guard: once a rider has any settlement ledger record or
  -- recorded payment, the legacy weekly overwrite authority is retired. A
  -- historical legacy row must never be recalculated or replaced.
  IF EXISTS (
       SELECT 1 FROM public.rider_settlement_requests req WHERE req.rider_id = p_rider_id
     )
     OR EXISTS (
       SELECT 1 FROM public.rider_payments pay WHERE pay.rider_id = p_rider_id
     )
     OR EXISTS (
       SELECT 1 FROM public.rider_earnings e WHERE e.rider_id = p_rider_id
     ) THEN
    RAISE EXCEPTION 'settle_rider_week_with_penalties: retired for riders using the settlement ledger';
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
    v_base_debt := v_prev_gross - v_prev_penalties - v_prev_paid + v_current_debt;
  ELSE
    v_base_debt := v_current_debt;
  END IF;

  -- Penalties already linked to a ledger/cutover settlement are never repicked.
  FOR v_row IN
    SELECT id, penalty_amount
      FROM public.order_returns
     WHERE rider_id = p_rider_id
       AND penalty_amount > 0
       AND penalty_applied_at IS NULL
       AND penalty_applied_settlement_id IS NULL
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

REVOKE ALL ON FUNCTION public.settle_rider_week_with_penalties(uuid, date, date, integer, numeric, numeric, text, numeric, numeric, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_rider_week_with_penalties(uuid, date, date, integer, numeric, numeric, text, numeric, numeric, numeric)
  TO service_role;

-- ── Ledger eligibility also respects legacy applied-deduction links ────────
CREATE OR REPLACE FUNCTION public.reserve_rider_settlement(
  p_rider_id UUID,
  p_notes TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing UUID;
  v_id UUID;
  v_earnings NUMERIC := 0;
  v_penalties NUMERIC := 0;
  v_debt NUMERIC := 0;
  v_cash NUMERIC := 0;
  v_debt_out NUMERIC := 0;
  v_debt_recovered NUMERIC := 0;
  v_row RECORD;
  v_earning_ids UUID[] := '{}';
  v_earning_amounts NUMERIC[] := '{}';
  v_penalty_ids UUID[] := '{}';
  v_penalty_amounts NUMERIC[] := '{}';
BEGIN
  IF p_rider_id IS NULL THEN
    RAISE EXCEPTION 'rider id is required';
  END IF;

  SELECT COALESCE(outstanding_penalty_debt, 0)
    INTO v_debt
    FROM public.riders
   WHERE id = p_rider_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rider not found';
  END IF;

  SELECT id INTO v_existing
    FROM public.rider_settlement_requests
   WHERE rider_id = p_rider_id AND status = 'pending'
   LIMIT 1;
  IF v_existing IS NOT NULL THEN
    RETURN public.get_rider_settlement_request_snapshot(v_existing);
  END IF;

  FOR v_row IN
    SELECT e.id, e.amount
      FROM public.rider_earnings e
     WHERE e.rider_id = p_rider_id
       AND e.amount IS NOT NULL
       AND e.amount > 0
       AND e.needs_review = false
       AND NOT EXISTS (
         SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id
       )
     ORDER BY e.earned_at NULLS LAST, e.id
     FOR UPDATE
  LOOP
    v_earnings := v_earnings + v_row.amount;
    v_earning_ids := array_append(v_earning_ids, v_row.id);
    v_earning_amounts := array_append(v_earning_amounts, v_row.amount);
  END LOOP;

  FOR v_row IN
    SELECT o.id, o.penalty_amount
      FROM public.order_returns o
     WHERE o.rider_id = p_rider_id
       AND o.penalty_amount > 0
       AND o.penalty_applied_at IS NULL
       AND o.penalty_applied_settlement_id IS NULL
       AND o.penalty_reserved_settlement_id IS NULL
     ORDER BY o.id
     FOR UPDATE
  LOOP
    v_penalties := v_penalties + v_row.penalty_amount;
    v_penalty_ids := array_append(v_penalty_ids, v_row.id);
    v_penalty_amounts := array_append(v_penalty_amounts, v_row.penalty_amount);
  END LOOP;

  IF v_earnings <= 0 AND v_penalties <= 0 THEN
    RAISE EXCEPTION 'No payable activity found for this rider';
  END IF;

  v_cash := GREATEST(0, v_earnings - v_penalties - v_debt);
  v_debt_out := GREATEST(0, v_penalties + v_debt - v_earnings);
  v_debt_recovered := LEAST(v_debt, GREATEST(0, v_earnings - v_penalties));

  INSERT INTO public.rider_settlement_requests (
    rider_id, status, earnings_total, penalties_total, debt_in,
    debt_recovered, debt_out, cash_amount, notes
  ) VALUES (
    p_rider_id, 'pending', v_earnings, v_penalties, v_debt,
    v_debt_recovered, v_debt_out, v_cash, p_notes
  ) RETURNING id INTO v_id;

  INSERT INTO public.rider_settlement_allocations (settlement_id, kind, earning_id, amount)
  SELECT v_id, 'earning', id, amount
    FROM unnest(v_earning_ids, v_earning_amounts) AS t(id, amount);

  INSERT INTO public.rider_settlement_allocations (settlement_id, kind, penalty_return_id, amount)
  SELECT v_id, 'penalty', id, amount
    FROM unnest(v_penalty_ids, v_penalty_amounts) AS t(id, amount);

  IF v_debt_recovered > 0 THEN
    INSERT INTO public.rider_settlement_allocations (settlement_id, kind, amount)
    VALUES (v_id, 'debt_recovery', v_debt_recovered);
  END IF;

  UPDATE public.order_returns o
     SET penalty_reserved_settlement_id = v_id
   WHERE o.id = ANY(v_penalty_ids);

  RETURN public.get_rider_settlement_request_snapshot(v_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_rider_settlement_position(p_rider_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'rider_id', p_rider_id,
    'outstanding_earnings', COALESCE((
      SELECT SUM(e.amount) FROM public.rider_earnings e
       WHERE e.rider_id = p_rider_id AND e.amount IS NOT NULL AND e.amount > 0
         AND e.needs_review = false
         AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)
    ), 0),
    'held_earnings', COALESCE((
      SELECT SUM(COALESCE(e.amount, 0)) FROM public.rider_earnings e
       WHERE e.rider_id = p_rider_id
         AND (e.needs_review = true OR e.amount IS NULL)
         AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)
    ), 0),
    'held_count', (
      SELECT COUNT(*) FROM public.rider_earnings e
       WHERE e.rider_id = p_rider_id
         AND (e.needs_review = true OR e.amount IS NULL)
         AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)
    ),
    'earnings_by_kind', jsonb_build_object(
      'delivery', COALESCE((SELECT SUM(e.amount) FROM public.rider_earnings e WHERE e.rider_id = p_rider_id AND e.source_kind = 'delivery' AND e.amount IS NOT NULL AND e.amount > 0 AND e.needs_review = false AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)), 0),
      'cancelled_after_pickup', COALESCE((SELECT SUM(e.amount) FROM public.rider_earnings e WHERE e.rider_id = p_rider_id AND e.source_kind = 'cancelled_after_pickup' AND e.amount IS NOT NULL AND e.amount > 0 AND e.needs_review = false AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)), 0),
      'return_leg', COALESCE((SELECT SUM(e.amount) FROM public.rider_earnings e WHERE e.rider_id = p_rider_id AND e.source_kind = 'return_leg' AND e.amount IS NOT NULL AND e.amount > 0 AND e.needs_review = false AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)), 0)
    ),
    'unapplied_penalties', COALESCE((
      SELECT SUM(o.penalty_amount) FROM public.order_returns o
       WHERE o.rider_id = p_rider_id AND o.penalty_amount > 0
         AND o.penalty_applied_at IS NULL
         AND o.penalty_applied_settlement_id IS NULL
         AND o.penalty_reserved_settlement_id IS NULL
    ), 0),
    'debt_outstanding', COALESCE((SELECT r.outstanding_penalty_debt FROM public.riders r WHERE r.id = p_rider_id), 0),
    'cash_payable', GREATEST(0,
      COALESCE((
        SELECT SUM(e.amount) FROM public.rider_earnings e
         WHERE e.rider_id = p_rider_id AND e.amount IS NOT NULL AND e.amount > 0
           AND e.needs_review = false
           AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)
      ), 0)
      - COALESCE((
        SELECT SUM(o.penalty_amount) FROM public.order_returns o
         WHERE o.rider_id = p_rider_id AND o.penalty_amount > 0
           AND o.penalty_applied_at IS NULL
           AND o.penalty_applied_settlement_id IS NULL
           AND o.penalty_reserved_settlement_id IS NULL
      ), 0)
      - COALESCE((SELECT r.outstanding_penalty_debt FROM public.riders r WHERE r.id = p_rider_id), 0)
    ),
    'pending', (
      SELECT public.get_rider_settlement_request_snapshot(req.id)
        FROM public.rider_settlement_requests req
       WHERE req.rider_id = p_rider_id AND req.status = 'pending'
       LIMIT 1
    ),
    'last_payment', (
      SELECT jsonb_build_object(
        'id', p.id, 'settlement_id', p.settlement_id, 'amount', p.amount,
        'confirmed_at', p.confirmed_at, 'confirmed_by', p.confirmed_by
      )
      FROM public.rider_payments p
      WHERE p.rider_id = p_rider_id
      ORDER BY p.confirmed_at DESC, p.id DESC
      LIMIT 1
    ),
    'confirmed_paid_total', COALESCE((
      SELECT SUM(p.amount) FROM public.rider_payments p WHERE p.rider_id = p_rider_id
    ), 0),
    'confirmed_payments_count', (
      SELECT COUNT(*) FROM public.rider_payments p WHERE p.rider_id = p_rider_id
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.list_rider_settlement_positions(
  p_period_start TIMESTAMPTZ,
  p_period_end TIMESTAMPTZ
) RETURNS TABLE (
  rider_id UUID,
  rider_name TEXT,
  rider_phone TEXT,
  is_online BOOLEAN,
  period_deliveries BIGINT,
  period_base_pay NUMERIC,
  period_return_pay NUMERIC,
  period_peak_pay NUMERIC,
  period_delivered_earnings NUMERIC,
  period_cancelled_earnings NUMERIC,
  period_return_leg_earnings NUMERIC,
  period_earnings NUMERIC,
  has_period_activity BOOLEAN,
  outstanding_earnings NUMERIC,
  held_earnings NUMERIC,
  unapplied_penalties NUMERIC,
  debt_outstanding NUMERIC,
  cash_payable NUMERIC,
  can_reserve BOOLEAN,
  pending_settlement_id UUID,
  pending_cash NUMERIC,
  pending_earnings NUMERIC,
  pending_penalties NUMERIC,
  pending_debt_in NUMERIC,
  pending_debt_out NUMERIC,
  pending_created_at TIMESTAMPTZ,
  pending_notes TEXT,
  last_payment_amount NUMERIC,
  last_payment_at TIMESTAMPTZ,
  period_confirmed_cash NUMERIC
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
WITH
eligible_f AS (
  SELECT e.rider_id, e.amount
    FROM public.rider_earnings e
   WHERE e.amount IS NOT NULL AND e.amount > 0 AND e.needs_review = false
     AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)
),
held_f AS (
  SELECT e.rider_id, COALESCE(e.amount, 0) AS amount
    FROM public.rider_earnings e
   WHERE (e.needs_review = true OR e.amount IS NULL)
     AND NOT EXISTS (SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id)
),
unres_pen AS (
  SELECT o.rider_id, o.penalty_amount
    FROM public.order_returns o
   WHERE o.penalty_amount > 0 AND o.penalty_applied_at IS NULL
     AND o.penalty_applied_settlement_id IS NULL
     AND o.penalty_reserved_settlement_id IS NULL
),
pending_req AS (
  SELECT * FROM public.rider_settlement_requests WHERE status = 'pending'
),
period_f AS (
  SELECT e.rider_id, e.source_kind, e.amount, e.base_pay, e.return_pay, e.peak_pay
    FROM public.rider_earnings e
   WHERE e.earned_at IS NOT NULL
     AND e.earned_at >= p_period_start AND e.earned_at < p_period_end
),
legacy_period AS (
  SELECT s.rider_id
    FROM public.rider_settlements s
   WHERE s.week_start = (p_period_start AT TIME ZONE 'Asia/Kolkata')::date
),
confirmed_period AS (
  SELECT r.rider_id, r.cash_amount
    FROM public.rider_settlement_requests r
   WHERE r.status = 'confirmed' AND r.confirmed_at >= p_period_start AND r.confirmed_at < p_period_end
),
universe AS (
  SELECT rider_id FROM eligible_f
  UNION SELECT rider_id FROM held_f
  UNION SELECT rider_id FROM unres_pen
  UNION SELECT rider_id FROM pending_req
  UNION SELECT rider_id FROM period_f
  UNION SELECT rider_id FROM legacy_period
  UNION SELECT rider_id FROM confirmed_period
  UNION SELECT id AS rider_id FROM public.riders WHERE COALESCE(outstanding_penalty_debt, 0) > 0
),
agg_f AS (
  SELECT rider_id, SUM(amount) AS total FROM eligible_f GROUP BY rider_id
),
agg_h AS (
  SELECT rider_id, SUM(amount) AS total FROM held_f GROUP BY rider_id
),
agg_p AS (
  SELECT rider_id, SUM(penalty_amount) AS total FROM unres_pen GROUP BY rider_id
),
agg_period AS (
  SELECT rider_id,
         COUNT(*) FILTER (WHERE source_kind = 'delivery') AS deliveries,
         CASE WHEN COUNT(*) FILTER (WHERE source_kind = 'delivery' AND base_pay IS NULL) > 0 THEN NULL
              ELSE COALESCE(SUM(base_pay) FILTER (WHERE source_kind = 'delivery'), 0) END AS base_pay,
         CASE WHEN COUNT(*) FILTER (WHERE source_kind = 'delivery' AND return_pay IS NULL) > 0 THEN NULL
              ELSE COALESCE(SUM(return_pay) FILTER (WHERE source_kind = 'delivery'), 0) END AS return_pay,
         CASE WHEN COUNT(*) FILTER (WHERE source_kind = 'delivery' AND peak_pay IS NULL) > 0 THEN NULL
              ELSE COALESCE(SUM(peak_pay) FILTER (WHERE source_kind = 'delivery'), 0) END AS peak_pay,
         COALESCE(SUM(COALESCE(amount, 0)) FILTER (WHERE source_kind = 'delivery'), 0) AS delivered_earnings,
         COALESCE(SUM(COALESCE(amount, 0)) FILTER (WHERE source_kind = 'cancelled_after_pickup'), 0) AS cancelled_earnings,
         COALESCE(SUM(COALESCE(amount, 0)) FILTER (WHERE source_kind = 'return_leg'), 0) AS return_leg_earnings
    FROM period_f GROUP BY rider_id
),
agg_confirmed_period AS (
  SELECT rider_id, SUM(cash_amount) AS cash FROM confirmed_period GROUP BY rider_id
),
last_pay AS (
  SELECT DISTINCT ON (p.rider_id) p.rider_id, p.amount, p.confirmed_at
    FROM public.rider_payments p
   ORDER BY p.rider_id, p.confirmed_at DESC, p.id DESC
)
SELECT
  r.id AS rider_id,
  r.name AS rider_name,
  r.phone AS rider_phone,
  r.is_online,
  COALESCE(ap.deliveries, 0) AS period_deliveries,
  CASE WHEN ap.rider_id IS NULL THEN 0 ELSE ap.base_pay END AS period_base_pay,
  CASE WHEN ap.rider_id IS NULL THEN 0 ELSE ap.return_pay END AS period_return_pay,
  CASE WHEN ap.rider_id IS NULL THEN 0 ELSE ap.peak_pay END AS period_peak_pay,
  COALESCE(ap.delivered_earnings, 0) AS period_delivered_earnings,
  COALESCE(ap.cancelled_earnings, 0) AS period_cancelled_earnings,
  COALESCE(ap.return_leg_earnings, 0) AS period_return_leg_earnings,
  COALESCE(ap.delivered_earnings, 0) + COALESCE(ap.cancelled_earnings, 0) + COALESCE(ap.return_leg_earnings, 0) AS period_earnings,
  EXISTS (
    SELECT 1 FROM public.rider_earnings e
     WHERE e.rider_id = r.id AND e.earned_at >= p_period_start AND e.earned_at < p_period_end
  ) AS has_period_activity,
  COALESCE(af.total, 0) AS outstanding_earnings,
  COALESCE(ah.total, 0) AS held_earnings,
  COALESCE(apn.total, 0) AS unapplied_penalties,
  COALESCE(r.outstanding_penalty_debt, 0) AS debt_outstanding,
  GREATEST(0, COALESCE(af.total, 0) - COALESCE(apn.total, 0) - COALESCE(r.outstanding_penalty_debt, 0)) AS cash_payable,
  (COALESCE(af.total, 0) > 0 OR COALESCE(apn.total, 0) > 0) AS can_reserve,
  pr.id AS pending_settlement_id,
  pr.cash_amount AS pending_cash,
  pr.earnings_total AS pending_earnings,
  pr.penalties_total AS pending_penalties,
  pr.debt_in AS pending_debt_in,
  pr.debt_out AS pending_debt_out,
  pr.created_at AS pending_created_at,
  pr.notes AS pending_notes,
  lp.amount AS last_payment_amount,
  lp.confirmed_at AS last_payment_at,
  COALESCE(acp.cash, 0) AS period_confirmed_cash
FROM universe u
JOIN public.riders r ON r.id = u.rider_id
LEFT JOIN agg_f af ON af.rider_id = r.id
LEFT JOIN agg_h ah ON ah.rider_id = r.id
LEFT JOIN agg_p apn ON apn.rider_id = r.id
LEFT JOIN agg_period ap ON ap.rider_id = r.id
LEFT JOIN pending_req pr ON pr.rider_id = r.id
LEFT JOIN last_pay lp ON lp.rider_id = r.id
LEFT JOIN agg_confirmed_period acp ON acp.rider_id = r.id;
$$;

-- ── Cutover reconciliation report ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_rider_settlement_reconciliation(
  p_rider_ids UUID[] DEFAULT NULL
) RETURNS TABLE (
  category TEXT,
  severity TEXT,
  rider_id UUID,
  legacy_settlement_id UUID,
  source_kind TEXT,
  source_id UUID,
  amount NUMERIC,
  detail JSONB
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
WITH
scoped_settlements AS (
  SELECT s.* FROM public.rider_settlements s
   WHERE p_rider_ids IS NULL OR s.rider_id = ANY(p_rider_ids)
),
recomputed AS (
  SELECT
    s.id,
    s.rider_id,
    s.week_start,
    s.week_end,
    s.total_earnings,
    s.total_bonus,
    s.total_amount,
    s.settled_at,
    COALESCE((
      SELECT SUM(COALESCE(o.rider_earning, 0))
        FROM public.orders o
       WHERE o.rider_id = s.rider_id
         AND o.order_status = 'delivered'
         AND o.deleted_at IS NULL
         AND o.delivered_at >= (s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND o.delivered_at < ((s.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND o.delivered_at <= s.settled_at
    ), 0)
    + COALESCE((
      SELECT SUM(COALESCE(o.rider_earning, 0))
        FROM public.orders o
       WHERE o.rider_id = s.rider_id
         AND o.order_status = 'cancelled'
         AND o.cancellation_stage IS NOT NULL
         AND o.deleted_at IS NULL
         AND o.updated_at >= (s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND o.updated_at < ((s.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND o.updated_at <= s.settled_at
    ), 0)
    + COALESCE((
      SELECT SUM(COALESCE(r.return_leg_earning, 0))
        FROM public.order_returns r
       WHERE r.rider_id = s.rider_id
         AND r.status = 'returned'
         AND r.confirmed_at >= (s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND r.confirmed_at < ((s.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND r.confirmed_at <= s.settled_at
    ), 0) AS recomputed_earnings
  FROM scoped_settlements s
),
mirrored AS (
  SELECT req.*
    FROM public.rider_settlement_requests req
   WHERE req.origin = 'legacy_cutover'
     AND (p_rider_ids IS NULL OR req.rider_id = ANY(p_rider_ids))
),
alloc_totals AS (
  SELECT
    a.settlement_id,
    COALESCE(SUM(a.amount) FILTER (WHERE a.kind = 'earning'), 0) AS earning_alloc,
    COALESCE(SUM(a.amount) FILTER (WHERE a.kind = 'penalty'), 0) AS penalty_alloc,
    COALESCE(SUM(a.amount) FILTER (WHERE a.kind = 'debt_recovery'), 0) AS debt_alloc
  FROM public.rider_settlement_allocations a
  JOIN mirrored m ON m.id = a.settlement_id
  GROUP BY a.settlement_id
),
legacy_payments AS (
  SELECT p.settlement_id, p.amount
    FROM public.rider_payments p
    JOIN mirrored m ON m.id = p.settlement_id
),
live_alloc AS (
  SELECT
    a.settlement_id,
    COALESCE(SUM(a.amount) FILTER (WHERE a.kind = 'earning'), 0) AS earning_alloc,
    COALESCE(SUM(a.amount) FILTER (WHERE a.kind = 'penalty'), 0) AS penalty_alloc,
    COALESCE(SUM(a.amount) FILTER (WHERE a.kind = 'debt_recovery'), 0) AS debt_alloc
  FROM public.rider_settlement_allocations a
  JOIN public.rider_settlement_requests req ON req.id = a.settlement_id
  WHERE req.origin = 'live' AND req.status IN ('pending', 'confirmed')
    AND (p_rider_ids IS NULL OR req.rider_id = ANY(p_rider_ids))
  GROUP BY a.settlement_id
),
rider_expected AS (
  SELECT
    r.id AS rider_id,
    COALESCE(r.total_settled, 0) AS total_settled,
    COALESCE((
      SELECT SUM(s.total_amount)
        FROM public.rider_settlements s
       WHERE s.rider_id = r.id
    ), 0)
    + COALESCE((
      SELECT SUM(p.amount)
        FROM public.rider_payments p
        JOIN public.rider_settlement_requests req ON req.id = p.settlement_id
       WHERE p.rider_id = r.id AND req.origin = 'live'
    ), 0) AS expected_recorded_total
  FROM public.riders r
  WHERE p_rider_ids IS NULL OR r.id = ANY(p_rider_ids)
),
findings AS (
  SELECT
    'missing_earning_amount'::text AS category,
    'review'::text AS severity,
    e.rider_id,
    NULL::uuid AS legacy_settlement_id,
    e.source_kind,
    e.id AS source_id,
    NULL::numeric AS amount,
    jsonb_build_object(
      'source_id', e.source_id, 'order_id', e.order_id, 'order_return_id', e.order_return_id,
      'earned_at', e.earned_at, 'amount', e.amount, 'components_known', e.components_known,
      'review_reason', e.review_reason
    ) AS detail
  FROM public.rider_earnings e
  WHERE (p_rider_ids IS NULL OR e.rider_id = ANY(p_rider_ids))
    AND e.amount IS NULL
    AND e.needs_review = true
  UNION ALL
  SELECT
    'missing_earning_date', 'review', e.rider_id, NULL::uuid, e.source_kind, e.id,
    e.amount,
    jsonb_build_object(
      'source_id', e.source_id, 'order_id', e.order_id, 'order_return_id', e.order_return_id,
      'earned_at', e.earned_at, 'amount', e.amount, 'review_reason', e.review_reason
    )
  FROM public.rider_earnings e
  WHERE (p_rider_ids IS NULL OR e.rider_id = ANY(p_rider_ids))
    AND e.earned_at IS NULL
    AND e.needs_review = true
  UNION ALL
  SELECT
    'held_earning', 'review', e.rider_id, NULL::uuid, e.source_kind, e.id,
    e.amount,
    jsonb_build_object(
      'source_id', e.source_id, 'order_id', e.order_id, 'earned_at', e.earned_at,
      'amount', e.amount, 'review_reason', e.review_reason
    )
  FROM public.rider_earnings e
  WHERE (p_rider_ids IS NULL OR e.rider_id = ANY(p_rider_ids))
    AND e.needs_review = true
    AND e.amount IS NOT NULL
    AND e.earned_at IS NOT NULL
  UNION ALL
  SELECT
    'unknown_components', 'info', e.rider_id, NULL::uuid, e.source_kind, e.id,
    e.amount,
    jsonb_build_object(
      'source_id', e.source_id, 'order_id', e.order_id, 'amount', e.amount,
      'base_pay', e.base_pay, 'return_pay', e.return_pay, 'peak_pay', e.peak_pay
    )
  FROM public.rider_earnings e
  WHERE (p_rider_ids IS NULL OR e.rider_id = ANY(p_rider_ids))
    AND e.components_known = false
    AND e.amount IS NOT NULL
  UNION ALL
  SELECT
    'legacy_settlement_overlap', 'review', a.rider_id, a.id, 'legacy_settlement', a.id,
    NULL::numeric,
    jsonb_build_object(
      'week_start', a.week_start, 'week_end', a.week_end,
      'overlaps_with', b.id, 'other_week_start', b.week_start, 'other_week_end', b.week_end
    )
  FROM scoped_settlements a
  JOIN scoped_settlements b
    ON a.rider_id = b.rider_id
   AND a.id < b.id
   AND a.week_start <= b.week_end
   AND b.week_start <= a.week_end
  UNION ALL
  SELECT
    'legacy_recomputed_earnings_variance', 'review', r.rider_id, r.id, 'legacy_settlement', r.id,
    r.recomputed_earnings - COALESCE(r.total_earnings, 0),
    jsonb_build_object(
      'stored_total_earnings', r.total_earnings,
      'stored_total_bonus', r.total_bonus,
      'recomputed_earnings', r.recomputed_earnings,
      'mirror_earnings_total', m.earnings_total,
      'week_start', r.week_start, 'week_end', r.week_end
    )
  FROM recomputed r
  JOIN mirrored m ON m.legacy_settlement_id = r.id
  WHERE r.recomputed_earnings <> COALESCE(r.total_earnings, 0)
  UNION ALL
  SELECT
    'legacy_earning_allocation_variance', 'review', m.rider_id, m.legacy_settlement_id,
    'legacy_settlement', m.legacy_settlement_id,
    m.earnings_total - COALESCE(a.earning_alloc, 0),
    jsonb_build_object(
      'earnings_total', m.earnings_total,
      'allocated_earnings', COALESCE(a.earning_alloc, 0),
      'unallocated_difference', m.earnings_total - COALESCE(a.earning_alloc, 0)
    )
  FROM mirrored m
  LEFT JOIN alloc_totals a ON a.settlement_id = m.id
  WHERE m.earnings_total <> COALESCE(a.earning_alloc, 0)
  UNION ALL
  SELECT
    'legacy_penalty_allocation_variance', 'review', m.rider_id, m.legacy_settlement_id,
    'legacy_settlement', m.legacy_settlement_id,
    m.penalties_total - COALESCE(a.penalty_alloc, 0),
    jsonb_build_object(
      'penalties_total', m.penalties_total,
      'allocated_penalties', COALESCE(a.penalty_alloc, 0)
    )
  FROM mirrored m
  LEFT JOIN alloc_totals a ON a.settlement_id = m.id
  WHERE m.penalties_total <> COALESCE(a.penalty_alloc, 0)
  UNION ALL
  SELECT
    'legacy_cash_variance', 'review', m.rider_id, m.legacy_settlement_id,
    'legacy_settlement', m.legacy_settlement_id,
    m.cash_amount - COALESCE(s.total_amount, 0),
    jsonb_build_object(
      'legacy_total_amount', s.total_amount,
      'mirrored_cash_amount', m.cash_amount
    )
  FROM mirrored m
  JOIN scoped_settlements s ON s.id = m.legacy_settlement_id
  WHERE m.cash_amount <> COALESCE(s.total_amount, 0)
  UNION ALL
  SELECT
    'legacy_payment_record_variance', 'review', m.rider_id, m.legacy_settlement_id,
    'legacy_settlement', m.legacy_settlement_id,
    COALESCE(p.amount, 0) - m.cash_amount,
    jsonb_build_object(
      'cash_amount', m.cash_amount,
      'payment_record_amount', p.amount
    )
  FROM mirrored m
  LEFT JOIN legacy_payments p ON p.settlement_id = m.id
  WHERE (m.cash_amount > 0 AND (p.amount IS NULL OR p.amount <> m.cash_amount))
     OR (m.cash_amount = 0 AND p.amount IS NOT NULL)
  UNION ALL
  SELECT
    'legacy_unexplained_movement', 'review', m.rider_id, m.legacy_settlement_id,
    'legacy_settlement', m.legacy_settlement_id,
    COALESCE(s.total_earnings, 0) + COALESCE(s.total_bonus, 0)
      - COALESCE(m.penalties_total, 0) - COALESCE(m.cash_amount, 0),
    jsonb_build_object(
      'stored_total_earnings', s.total_earnings,
      'stored_total_bonus', s.total_bonus,
      'penalties_total', m.penalties_total,
      'cash_amount', m.cash_amount,
      'difference', COALESCE(s.total_earnings, 0) + COALESCE(s.total_bonus, 0)
        - COALESCE(m.penalties_total, 0) - COALESCE(m.cash_amount, 0)
    )
  FROM mirrored m
  JOIN scoped_settlements s ON s.id = m.legacy_settlement_id
  WHERE (COALESCE(s.total_earnings, 0) + COALESCE(s.total_bonus, 0)
      - COALESCE(m.penalties_total, 0) - COALESCE(m.cash_amount, 0)) <> 0
  UNION ALL
  SELECT
    'ambiguous_payment_attribution', 'review', m.rider_id, m.legacy_settlement_id,
    'legacy_settlement', m.legacy_settlement_id,
    m.cash_amount,
    jsonb_build_object(
      'total_amount', s.total_amount,
      'total_earnings', s.total_earnings,
      'total_bonus', s.total_bonus,
      'settled_at', s.settled_at
    )
  FROM mirrored m
  JOIN scoped_settlements s ON s.id = m.legacy_settlement_id
  WHERE COALESCE(s.total_amount, 0) > 0
    AND COALESCE(s.total_earnings, 0) <= 0
    AND COALESCE(s.total_bonus, 0) <= 0
  UNION ALL
  SELECT
    'orphaned_penalty_link', 'review', o.rider_id, o.penalty_applied_settlement_id,
    'order_return', o.id, o.penalty_amount,
    jsonb_build_object(
      'order_id', o.order_id, 'penalty_amount', o.penalty_amount,
      'penalty_applied_at', o.penalty_applied_at,
      'penalty_applied_settlement_id', o.penalty_applied_settlement_id
    )
  FROM public.order_returns o
  WHERE (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
    AND o.penalty_applied_settlement_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.rider_settlements s WHERE s.id = o.penalty_applied_settlement_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.rider_settlement_requests req
       WHERE req.id = o.penalty_applied_settlement_id AND req.status = 'confirmed'
    )
  UNION ALL
  SELECT
    'penalty_rider_mismatch', 'review', o.rider_id, o.penalty_applied_settlement_id,
    'order_return', o.id, o.penalty_amount,
    jsonb_build_object(
      'order_id', o.order_id, 'penalty_amount', o.penalty_amount,
      'settlement_rider_id', COALESCE(s.rider_id, req.rider_id),
      'penalty_rider_id', o.rider_id
    )
  FROM public.order_returns o
  LEFT JOIN public.rider_settlements s ON s.id = o.penalty_applied_settlement_id
  LEFT JOIN public.rider_settlement_requests req ON req.id = o.penalty_applied_settlement_id
  WHERE (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
    AND (
      (s.id IS NOT NULL AND s.rider_id <> o.rider_id)
      OR (req.id IS NOT NULL AND req.rider_id <> o.rider_id)
    )
  UNION ALL
  SELECT
    'penalty_missing_applied_date', 'review', o.rider_id, o.penalty_applied_settlement_id,
    'order_return', o.id, o.penalty_amount,
    jsonb_build_object(
      'order_id', o.order_id, 'penalty_amount', o.penalty_amount,
      'penalty_applied_at', o.penalty_applied_at,
      'penalty_applied_settlement_id', o.penalty_applied_settlement_id
    )
  FROM public.order_returns o
  WHERE (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
    AND o.penalty_applied_settlement_id IS NOT NULL
    AND o.penalty_applied_at IS NULL
  UNION ALL
  SELECT
    'penalty_invalid_amount', 'review', o.rider_id, o.penalty_applied_settlement_id,
    'order_return', o.id, o.penalty_amount,
    jsonb_build_object(
      'order_id', o.order_id, 'penalty_amount', o.penalty_amount,
      'penalty_applied_settlement_id', o.penalty_applied_settlement_id
    )
  FROM public.order_returns o
  WHERE (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
    AND o.penalty_applied_settlement_id IS NOT NULL
    AND (o.penalty_amount IS NULL OR o.penalty_amount <= 0)
  UNION ALL
  SELECT
    'legacy_penalty_unallocated', 'review', o.rider_id, o.penalty_applied_settlement_id,
    'order_return', o.id, o.penalty_amount,
    jsonb_build_object(
      'order_id', o.order_id, 'penalty_amount', o.penalty_amount
    )
  FROM public.order_returns o
  JOIN public.rider_settlements s
    ON s.id = o.penalty_applied_settlement_id
   AND s.rider_id = o.rider_id
  WHERE (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
    AND o.penalty_amount > 0
    AND NOT EXISTS (
      SELECT 1 FROM public.rider_settlement_allocations a WHERE a.penalty_return_id = o.id
    )
  UNION ALL
  SELECT
    'legacy_covered_earning_unallocated', 'review', e.rider_id, NULL::uuid,
    e.source_kind, e.id, e.amount,
    jsonb_build_object(
      'source_id', e.source_id, 'order_id', e.order_id, 'earned_at', e.earned_at,
      'amount', e.amount
    )
  FROM public.rider_earnings e
  WHERE (p_rider_ids IS NULL OR e.rider_id = ANY(p_rider_ids))
    AND e.amount IS NOT NULL
    AND e.amount > 0
    AND e.needs_review = false
    AND e.earned_at IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id
    )
    AND (
      SELECT COUNT(*)
        FROM public.rider_settlements s
       WHERE s.rider_id = e.rider_id
         AND e.earned_at >= (s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND e.earned_at < ((s.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND e.earned_at <= s.settled_at
    ) = 1
  UNION ALL
  SELECT
    'rider_total_settled_variance', 'review', r.rider_id, NULL::uuid, 'rider', r.rider_id,
    r.expected_recorded_total - r.total_settled,
    jsonb_build_object(
      'total_settled', r.total_settled,
      'expected_recorded_total', r.expected_recorded_total
    )
  FROM rider_expected r
  WHERE r.expected_recorded_total <> r.total_settled
  UNION ALL
  SELECT
    'request_integrity_variance', 'review', req.rider_id, req.legacy_settlement_id,
    'settlement_request', req.id, NULL::numeric,
    jsonb_build_object(
      'status', req.status,
      'earnings_total', req.earnings_total,
      'earning_alloc', COALESCE(a.earning_alloc, 0),
      'penalties_total', req.penalties_total,
      'penalty_alloc', COALESCE(a.penalty_alloc, 0),
      'debt_recovered', req.debt_recovered,
      'debt_alloc', COALESCE(a.debt_alloc, 0),
      'cash_amount', req.cash_amount,
      'payment_amount', p.amount
    )
  FROM public.rider_settlement_requests req
  LEFT JOIN live_alloc a ON a.settlement_id = req.id
  LEFT JOIN public.rider_payments p ON p.settlement_id = req.id
  WHERE req.origin = 'live'
    AND req.status IN ('pending', 'confirmed')
    AND (p_rider_ids IS NULL OR req.rider_id = ANY(p_rider_ids))
    AND (
      req.earnings_total <> COALESCE(a.earning_alloc, 0)
      OR req.penalties_total <> COALESCE(a.penalty_alloc, 0)
      OR req.debt_recovered <> COALESCE(a.debt_alloc, 0)
      OR (req.status = 'confirmed' AND req.cash_amount <> COALESCE(p.amount, 0))
      OR (req.status = 'pending' AND p.amount IS NOT NULL)
    )
)
SELECT
  f.category,
  f.severity,
  f.rider_id,
  f.legacy_settlement_id,
  f.source_kind,
  f.source_id,
  f.amount,
  f.detail
FROM findings f
ORDER BY f.category, f.rider_id, f.legacy_settlement_id, f.source_id;
$$;

-- ── Repeatable cutover ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.run_rider_settlement_cutover(
  p_rider_ids UUID[] DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_earnings_inserted INTEGER := 0;
  v_earnings_inserted_tmp INTEGER := 0;
  v_legacy_mirrored INTEGER := 0;
  v_payments_created INTEGER := 0;
  v_earning_allocations INTEGER := 0;
  v_penalty_allocations INTEGER := 0;
  v_ambiguous_held INTEGER := 0;
  v_underrecorded_held INTEGER := 0;
  v_discrepancies INTEGER := 0;
  v_run_id UUID;
  v_summary JSONB;
BEGIN
  -- Serialize cutover with live reservations/confirmations for the same riders.
  PERFORM 1
    FROM public.riders r
   WHERE p_rider_ids IS NULL OR r.id = ANY(p_rider_ids)
   ORDER BY r.id
     FOR UPDATE;

  -- 1. Backfill delivered order earnings from stored order facts only.
  INSERT INTO public.rider_earnings (
    rider_id, restaurant_id, source_kind, source_id, order_id, batch_id,
    earned_at, amount, base_pay, return_pay, peak_pay, components_known,
    needs_review, review_reason
  )
  SELECT
    o.rider_id, o.restaurant_id, 'delivery', o.id, o.id, o.batch_id,
    o.delivered_at, o.rider_earning, o.rider_base_pay, o.rider_return_pay, o.rider_peak_pay,
    (o.rider_base_pay IS NOT NULL AND o.rider_return_pay IS NOT NULL AND o.rider_peak_pay IS NOT NULL),
    (o.rider_earning IS NULL OR o.delivered_at IS NULL),
    CASE
      WHEN o.rider_earning IS NULL AND o.delivered_at IS NULL
        THEN 'legacy delivered order missing earning amount and delivery instant'
      WHEN o.rider_earning IS NULL THEN 'legacy delivered order missing earning amount'
      WHEN o.delivered_at IS NULL THEN 'legacy delivered order missing delivery instant'
      ELSE NULL
    END
  FROM public.orders o
  WHERE o.order_status = 'delivered'
    AND o.rider_id IS NOT NULL
    AND (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
  ON CONFLICT (source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_earnings_inserted = ROW_COUNT;

  -- 2. Backfill cancelled-after-pickup earnings. Legacy rows only record the
  -- last order update time (which refund processing can later overwrite), so
  -- no cancellation instant is invented: the known amount is held for review.
  INSERT INTO public.rider_earnings (
    rider_id, restaurant_id, source_kind, source_id, order_id, batch_id,
    earned_at, amount, base_pay, return_pay, peak_pay, components_known,
    needs_review, review_reason
  )
  SELECT
    o.rider_id, o.restaurant_id, 'cancelled_after_pickup', o.id, o.id, o.batch_id,
    NULL, o.rider_earning, o.rider_base_pay, o.rider_return_pay, o.rider_peak_pay,
    (o.rider_base_pay IS NOT NULL AND o.rider_return_pay IS NOT NULL AND o.rider_peak_pay IS NOT NULL),
    true,
    CASE
      WHEN o.rider_earning IS NULL
        THEN 'legacy cancelled order missing earning amount and cancellation instant'
      ELSE 'legacy cancelled order missing cancellation instant'
    END
  FROM public.orders o
  WHERE o.order_status = 'cancelled'
    AND o.rider_id IS NOT NULL
    AND o.cancellation_stage IS NOT NULL
    AND (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
  ON CONFLICT (source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_earnings_inserted_tmp = ROW_COUNT;
  v_earnings_inserted := v_earnings_inserted + v_earnings_inserted_tmp;

  -- 3. Backfill return-leg earnings for completed handbacks.
  INSERT INTO public.rider_earnings (
    rider_id, restaurant_id, source_kind, source_id, order_id, order_return_id,
    batch_id, earned_at, amount, base_pay, return_pay, peak_pay,
    components_known, needs_review, review_reason
  )
  SELECT
    r.rider_id, r.restaurant_id, 'return_leg', r.id, r.order_id, r.id,
    r.batch_id, COALESCE(r.confirmed_at, r.handed_back_at), r.return_leg_earning,
    NULL, r.return_leg_earning, NULL,
    true,
    (COALESCE(r.confirmed_at, r.handed_back_at) IS NULL),
    CASE
      WHEN COALESCE(r.confirmed_at, r.handed_back_at) IS NULL
        THEN 'legacy return missing confirmation instant'
      ELSE NULL
    END
  FROM public.order_returns r
  WHERE r.rider_id IS NOT NULL
    AND r.status = 'returned'
    AND r.return_leg_earning > 0
    AND (p_rider_ids IS NULL OR r.rider_id = ANY(p_rider_ids))
  ON CONFLICT (source_kind, source_id) DO NOTHING;
  GET DIAGNOSTICS v_earnings_inserted_tmp = ROW_COUNT;
  v_earnings_inserted := v_earnings_inserted + v_earnings_inserted_tmp;

  -- 4. Holdings for earnings covered by more than one legacy settlement:
  -- attribution is ambiguous, so the amount is held instead of offered again.
  UPDATE public.rider_earnings e
     SET needs_review = true,
         review_reason = 'ambiguous: multiple legacy settlements cover this earning'
    FROM (
      SELECT e2.id AS earning_id
        FROM public.rider_earnings e2
        JOIN public.rider_settlements s
          ON s.rider_id = e2.rider_id
         AND e2.earned_at IS NOT NULL
         AND e2.earned_at >= (s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND e2.earned_at < ((s.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
         AND e2.earned_at <= s.settled_at
       WHERE (p_rider_ids IS NULL OR e2.rider_id = ANY(p_rider_ids))
         AND e2.amount IS NOT NULL
         AND e2.amount > 0
         AND e2.needs_review = false
         AND NOT EXISTS (
           SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e2.id
         )
       GROUP BY e2.id
      HAVING COUNT(*) > 1
    ) ambiguous
   WHERE e.id = ambiguous.earning_id;
  GET DIAGNOSTICS v_ambiguous_held = ROW_COUNT;

  -- 4b. Hold known earnings covered by a legacy settlement whose recorded
  -- gross is lower than those covered facts: whether the difference was paid
  -- is uncertain, so it stays on review instead of being silently marked paid.
  UPDATE public.rider_earnings e
     SET needs_review = true,
         review_reason = 'ambiguous: legacy settlement recorded earnings below covered facts'
    FROM (
      SELECT DISTINCT c.earning_id
        FROM (
          SELECT
            e2.id AS earning_id,
            SUM(e2.amount) OVER (PARTITION BY s2.id) AS covered_total,
            GREATEST(
              COALESCE(s2.total_earnings, 0) + COALESCE(s2.total_bonus, 0),
              0
            ) AS recorded_total
          FROM public.rider_settlements s2
          JOIN public.rider_earnings e2
            ON e2.rider_id = s2.rider_id
           AND e2.earned_at >= (s2.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND e2.earned_at < ((s2.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND e2.earned_at <= s2.settled_at
         WHERE (p_rider_ids IS NULL OR e2.rider_id = ANY(p_rider_ids))
           AND e2.amount IS NOT NULL
           AND e2.amount > 0
           AND e2.needs_review = false
           AND NOT EXISTS (
             SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e2.id
           )
        ) c
       WHERE c.covered_total > c.recorded_total
    ) underrecorded
   WHERE e.id = underrecorded.earning_id;
  GET DIAGNOSTICS v_underrecorded_held = ROW_COUNT;

  -- 5. Mirror legacy settlements as historical confirmed requests.
  INSERT INTO public.rider_settlement_requests (
    rider_id, status, earnings_total, penalties_total, debt_in,
    debt_recovered, debt_out, cash_amount, notes, origin, legacy_settlement_id,
    created_at, updated_at, confirmed_at, confirmed_by
  )
  SELECT
    s.rider_id,
    'confirmed',
    GREATEST(COALESCE(s.total_earnings, 0), 0),
    COALESCE(ps.total, 0),
    0, 0, 0,
    GREATEST(COALESCE(s.total_amount, 0), 0),
    s.notes,
    'legacy_cutover',
    s.id,
    COALESCE(s.created_at, s.settled_at),
    s.settled_at,
    s.settled_at,
    'legacy_cutover'
  FROM public.rider_settlements s
  LEFT JOIN (
    SELECT o.penalty_applied_settlement_id AS legacy_settlement_id, SUM(o.penalty_amount) AS total
      FROM public.order_returns o
      JOIN public.rider_settlements s2
        ON s2.id = o.penalty_applied_settlement_id
       AND s2.rider_id = o.rider_id
     WHERE o.penalty_amount > 0
       AND (p_rider_ids IS NULL OR s2.rider_id = ANY(p_rider_ids))
     GROUP BY o.penalty_applied_settlement_id
  ) ps ON ps.legacy_settlement_id = s.id
  WHERE p_rider_ids IS NULL OR s.rider_id = ANY(p_rider_ids)
  ON CONFLICT (legacy_settlement_id) WHERE legacy_settlement_id IS NOT NULL DO NOTHING;
  GET DIAGNOSTICS v_legacy_mirrored = ROW_COUNT;

  -- 6. Record historical cash once (cash_amount > 0 only; zero-cash rows stay
  -- visible as accounting history without inventing a transfer).
  INSERT INTO public.rider_payments (
    settlement_id, rider_id, amount, confirmed_at, confirmed_by, created_at
  )
  SELECT
    req.id, req.rider_id, req.cash_amount, req.confirmed_at, 'legacy_cutover', req.confirmed_at
  FROM public.rider_settlement_requests req
  WHERE req.origin = 'legacy_cutover'
    AND req.cash_amount > 0
    AND (p_rider_ids IS NULL OR req.rider_id = ANY(p_rider_ids))
  ON CONFLICT (settlement_id) DO NOTHING;
  GET DIAGNOSTICS v_payments_created = ROW_COUNT;

  -- 7. Attribute accounted-for earnings to the single legacy settlement that
  -- covered them so they are never offered again by the new workflow.
  INSERT INTO public.rider_settlement_allocations (
    settlement_id, kind, earning_id, amount, created_at
  )
  SELECT
    c.settlement_id, 'earning', c.earning_id, c.amount, c.created_at
  FROM (
    SELECT
      req.id AS settlement_id,
      e.id AS earning_id,
      e.amount,
      req.confirmed_at AS created_at,
      COUNT(*) OVER (PARTITION BY e.id) AS cover_count
    FROM public.rider_earnings e
    JOIN public.rider_settlements s
      ON s.rider_id = e.rider_id
     AND e.earned_at IS NOT NULL
     AND e.earned_at >= (s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata')
     AND e.earned_at < ((s.week_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
     AND e.earned_at <= s.settled_at
    JOIN public.rider_settlement_requests req
      ON req.legacy_settlement_id = s.id
    WHERE (p_rider_ids IS NULL OR e.rider_id = ANY(p_rider_ids))
      AND e.amount IS NOT NULL
      AND e.amount > 0
      AND e.needs_review = false
      AND NOT EXISTS (
        SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = e.id
      )
  ) c
  WHERE c.cover_count = 1
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_earning_allocations = ROW_COUNT;

  -- 8. Preserve applied deduction links on the mirrored historical settlement.
  INSERT INTO public.rider_settlement_allocations (
    settlement_id, kind, penalty_return_id, amount, created_at
  )
  SELECT
    req.id, 'penalty', o.id, o.penalty_amount, req.confirmed_at
  FROM public.order_returns o
  JOIN public.rider_settlements s
    ON s.id = o.penalty_applied_settlement_id
   AND s.rider_id = o.rider_id
  JOIN public.rider_settlement_requests req
    ON req.legacy_settlement_id = s.id
  WHERE o.penalty_amount > 0
    AND (p_rider_ids IS NULL OR o.rider_id = ANY(p_rider_ids))
    AND NOT EXISTS (
      SELECT 1 FROM public.rider_settlement_allocations a WHERE a.penalty_return_id = o.id
    )
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_penalty_allocations = ROW_COUNT;

  -- Opening debt (riders.outstanding_penalty_debt) and total_settled are
  -- preserved as-is; discrepancies are reported, never rewritten.

  SELECT COUNT(*) INTO v_discrepancies
    FROM public.get_rider_settlement_reconciliation(p_rider_ids);

  v_summary := jsonb_build_object(
    'rider_scope', CASE WHEN p_rider_ids IS NULL THEN NULL ELSE to_jsonb(p_rider_ids) END,
    'earnings_inserted', v_earnings_inserted,
    'ambiguous_earnings_held', v_ambiguous_held,
    'underrecorded_legacy_earnings_held', v_underrecorded_held,
    'legacy_settlements_mirrored', v_legacy_mirrored,
    'payments_created', v_payments_created,
    'earning_allocations_created', v_earning_allocations,
    'penalty_allocations_created', v_penalty_allocations,
    'discrepancy_count', v_discrepancies,
    'active_payment_authority', 'rider_settlement_requests'
  );

  INSERT INTO public.rider_settlement_cutover_runs (rider_scope, summary, discrepancy_count)
  VALUES (p_rider_ids, v_summary, v_discrepancies)
  RETURNING id INTO v_run_id;

  RETURN v_summary || jsonb_build_object('run_id', v_run_id);
END;
$$;

-- ── Function grants ────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.get_rider_settlement_reconciliation(uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.run_rider_settlement_cutover(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_rider_settlement_reconciliation(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.run_rider_settlement_cutover(uuid[]) TO service_role;
