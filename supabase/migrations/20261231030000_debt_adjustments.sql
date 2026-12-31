-- Spec #225 workstream C (tickets #243/#244): owner debt adjustments.
-- Additive and restaurant-neutral. Adds permanent, immutable debt movement
-- facts (repayment, waiver, correction, settlement earnings deduction) on top
-- of Phase 1's authoritative settlement ledger. riders.outstanding_penalty_debt
-- remains the single derived debt balance updated atomically under rider lock;
-- confirmed settlement facts remain canonical.

-- ── Reserved debt recorded on a pending settlement ─────────────────────────
ALTER TABLE public.rider_settlement_requests
  ADD COLUMN IF NOT EXISTS debt_reserved NUMERIC(12,2);

ALTER TABLE public.rider_settlement_requests
  DROP CONSTRAINT IF EXISTS rider_settlement_requests_debt_reserved_check;
ALTER TABLE public.rider_settlement_requests
  ADD CONSTRAINT rider_settlement_requests_debt_reserved_check
  CHECK (debt_reserved IS NULL OR debt_reserved >= 0);

-- ── Immutable debt movement facts ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.rider_debt_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  movement_type TEXT NOT NULL CHECK (
    movement_type IN ('settlement_earnings_deduction', 'repayment', 'waiver', 'correction')
  ),
  -- Positive magnitude for repayment/waiver/settlement deduction; signed
  -- (positive increases debt, negative reduces debt) for correction.
  amount NUMERIC(12,2) NOT NULL,
  reason TEXT,
  reference TEXT,
  reference_kind TEXT CHECK (
    reference_kind IS NULL OR reference_kind IN ('entry', 'penalty', 'settlement')
  ),
  reference_id UUID,
  settlement_id UUID REFERENCES public.rider_settlement_requests(id) ON DELETE RESTRICT,
  original_entry_id UUID REFERENCES public.rider_debt_movements(id) ON DELETE RESTRICT,
  recorded_by_role TEXT NOT NULL DEFAULT 'owner',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  client_request_id TEXT,
  balance_after NUMERIC(12,2) NOT NULL CHECK (balance_after >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rider_debt_movements_amount_sign CHECK (
    (movement_type = 'correction' AND amount <> 0)
    OR (movement_type <> 'correction' AND amount > 0)
  ),
  CONSTRAINT rider_debt_movements_reference_shape CHECK (
    (reference_kind IS NULL) = (reference_id IS NULL)
  ),
  CONSTRAINT rider_debt_movements_client_request_nonempty CHECK (
    client_request_id IS NULL OR length(btrim(client_request_id)) > 0
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_debt_movement_client_request
  ON public.rider_debt_movements (rider_id, client_request_id)
  WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_debt_movement_settlement_deduction
  ON public.rider_debt_movements (settlement_id)
  WHERE movement_type = 'settlement_earnings_deduction' AND settlement_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rider_debt_movements_rider_recorded
  ON public.rider_debt_movements (rider_id, recorded_at DESC, created_at DESC, id DESC);

ALTER TABLE public.rider_debt_movements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages rider_debt_movements" ON public.rider_debt_movements;
CREATE POLICY "Service role manages rider_debt_movements"
  ON public.rider_debt_movements FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

REVOKE ALL ON TABLE public.rider_debt_movements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rider_debt_movements TO service_role;

CREATE OR REPLACE FUNCTION public.guard_rider_debt_movement_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rider debt movements are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_rider_debt_movement_immutable ON public.rider_debt_movements;
CREATE TRIGGER trg_guard_rider_debt_movement_immutable
  BEFORE UPDATE OR DELETE ON public.rider_debt_movements
  FOR EACH ROW EXECUTE FUNCTION public.guard_rider_debt_movement_immutable();

-- ── Settlement request immutability also guards debt_reserved ──────────────
CREATE OR REPLACE FUNCTION public.guard_rider_settlement_request_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'recorded rider settlement requests are immutable';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.rider_id IS DISTINCT FROM OLD.rider_id
    OR NEW.restaurant_id IS DISTINCT FROM OLD.restaurant_id
    OR NEW.origin IS DISTINCT FROM OLD.origin
    OR NEW.legacy_settlement_id IS DISTINCT FROM OLD.legacy_settlement_id
    OR NEW.earnings_total IS DISTINCT FROM OLD.earnings_total
    OR NEW.penalties_total IS DISTINCT FROM OLD.penalties_total
    OR NEW.debt_in IS DISTINCT FROM OLD.debt_in
    OR NEW.debt_recovered IS DISTINCT FROM OLD.debt_recovered
    OR NEW.debt_out IS DISTINCT FROM OLD.debt_out
    OR NEW.debt_reserved IS DISTINCT FROM OLD.debt_reserved
    OR NEW.cash_amount IS DISTINCT FROM OLD.cash_amount
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR OLD.status <> 'pending'
  ) THEN
    RAISE EXCEPTION 'recorded rider settlement requests are immutable';
  END IF;
  RETURN NEW;
END;
$$;

-- ── Snapshot includes the recorded reserved amount ─────────────────────────
CREATE OR REPLACE FUNCTION public.get_rider_settlement_request_snapshot(p_settlement_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'id', r.id,
    'rider_id', r.rider_id,
    'status', r.status,
    'origin', r.origin,
    'legacy_settlement_id', r.legacy_settlement_id,
    'earnings_total', r.earnings_total,
    'penalties_total', r.penalties_total,
    'debt_in', r.debt_in,
    'debt_recovered', r.debt_recovered,
    'debt_reserved', COALESCE(r.debt_reserved, r.debt_recovered, 0),
    'debt_out', r.debt_out,
    'cash_amount', r.cash_amount,
    'notes', r.notes,
    'created_at', r.created_at,
    'confirmed_at', r.confirmed_at,
    'confirmed_by', r.confirmed_by,
    'cancelled_at', r.cancelled_at,
    'payment', (
      SELECT jsonb_build_object(
        'id', p.id, 'amount', p.amount, 'confirmed_at', p.confirmed_at, 'confirmed_by', p.confirmed_by
      )
      FROM public.rider_payments p
      WHERE p.settlement_id = r.id
      LIMIT 1
    ),
    'items', COALESCE((
      SELECT jsonb_agg(item ORDER BY item->>'kind', item->>'created_at')
      FROM (
        SELECT jsonb_build_object(
          'id', a.id,
          'kind', a.kind,
          'amount', a.amount,
          'earning_id', e.id,
          'source_kind', e.source_kind,
          'source_id', e.source_id,
          'order_id', e.order_id,
          'earned_at', e.earned_at,
          'base_pay', e.base_pay,
          'return_pay', e.return_pay,
          'peak_pay', e.peak_pay,
          'components_known', e.components_known,
          'needs_review', e.needs_review,
          'created_at', a.created_at
        ) AS item
        FROM public.rider_settlement_allocations a
        JOIN public.rider_earnings e ON e.id = a.earning_id
        WHERE a.settlement_id = r.id AND a.kind = 'earning'
        UNION ALL
        SELECT jsonb_build_object(
          'id', a.id,
          'kind', a.kind,
          'amount', a.amount,
          'penalty_return_id', o.id,
          'order_id', o.order_id,
          'confirmed_at', o.confirmed_at,
          'penalty_reason', o.penalty_reason,
          'created_at', a.created_at
        ) AS item
        FROM public.rider_settlement_allocations a
        JOIN public.order_returns o ON o.id = a.penalty_return_id
        WHERE a.settlement_id = r.id AND a.kind = 'penalty'
        UNION ALL
        SELECT jsonb_build_object(
          'id', a.id,
          'kind', a.kind,
          'amount', a.amount,
          'created_at', a.created_at
        ) AS item
        FROM public.rider_settlement_allocations a
        WHERE a.settlement_id = r.id AND a.kind = 'debt_recovery'
      ) items
    ), '[]'::jsonb),
    'periods', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'week_start', w.week_start,
        'week_end', w.week_start + 6,
        'amount', w.amount
      ) ORDER BY w.week_start)
      FROM (
        SELECT date_trunc('week', (e.earned_at AT TIME ZONE 'Asia/Kolkata'))::date AS week_start,
               SUM(a.amount) AS amount
        FROM public.rider_settlement_allocations a
        JOIN public.rider_earnings e ON e.id = a.earning_id
        WHERE a.settlement_id = r.id AND a.kind = 'earning' AND e.earned_at IS NOT NULL
        GROUP BY 1
      ) w
    ), '[]'::jsonb)
  )
  FROM public.rider_settlement_requests r
  WHERE r.id = p_settlement_id;
$$;

-- ── Reserve records exact debt reserved for recovery ───────────────────────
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
    debt_recovered, debt_reserved, debt_out, cash_amount, notes
  ) VALUES (
    p_rider_id, 'pending', v_earnings, v_penalties, v_debt,
    v_debt_recovered, v_debt_recovered, v_debt_out, v_cash, p_notes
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

-- ── Confirm commits reserved recovery against current debt ─────────────────
-- Debt may have been adjusted during the pending window, but only above the
-- reserved amount. Confirm applies the reserved recovery to the current
-- balance, adds any unabsorbed penalty shortfall from the reservation, and
-- records one immutable settlement-earnings-deduction movement.
CREATE OR REPLACE FUNCTION public.confirm_rider_settlement(
  p_settlement_id UUID,
  p_confirmed_by TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req RECORD;
  v_rider RECORD;
  v_penalty_count INTEGER := 0;
  v_expected_penalty_count INTEGER := 0;
  v_now TIMESTAMPTZ := now();
  v_reserved NUMERIC := 0;
  v_new_penalty_debt NUMERIC := 0;
  v_new_debt NUMERIC := 0;
BEGIN
  SELECT * INTO v_req
    FROM public.rider_settlement_requests
   WHERE id = p_settlement_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settlement not found';
  END IF;

  IF v_req.status = 'confirmed' THEN
    RETURN public.get_rider_settlement_request_snapshot(v_req.id);
  END IF;
  IF v_req.status = 'cancelled' THEN
    RAISE EXCEPTION 'settlement was cancelled';
  END IF;

  SELECT id, COALESCE(outstanding_penalty_debt, 0) AS debt
    INTO v_rider
    FROM public.riders
   WHERE id = v_req.rider_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rider not found';
  END IF;

  v_reserved := COALESCE(v_req.debt_reserved, v_req.debt_recovered, 0);
  IF v_rider.debt < v_reserved THEN
    RAISE EXCEPTION 'rider debt is below the reserved recovery amount; cancel and reserve again';
  END IF;

  SELECT COUNT(*) INTO v_expected_penalty_count
    FROM public.rider_settlement_allocations a
   WHERE a.settlement_id = v_req.id AND a.kind = 'penalty';

  UPDATE public.order_returns o
     SET penalty_applied_at = v_now,
         penalty_applied_settlement_id = v_req.id,
         penalty_reserved_settlement_id = NULL
   WHERE o.id IN (
     SELECT a.penalty_return_id FROM public.rider_settlement_allocations a
      WHERE a.settlement_id = v_req.id AND a.kind = 'penalty'
   )
   AND o.penalty_applied_at IS NULL
   AND o.penalty_reserved_settlement_id = v_req.id;
  GET DIAGNOSTICS v_penalty_count = ROW_COUNT;
  IF v_penalty_count <> v_expected_penalty_count THEN
    RAISE EXCEPTION 'reserved penalty set changed; cancel and reserve again';
  END IF;

  IF v_req.cash_amount > 0 THEN
    INSERT INTO public.rider_payments (
      settlement_id, rider_id, amount, confirmed_at, confirmed_by
    ) VALUES (
      v_req.id, v_req.rider_id, v_req.cash_amount, v_now, p_confirmed_by
    )
    ON CONFLICT (settlement_id) DO NOTHING;
  END IF;

  v_new_penalty_debt := GREATEST(
    0,
    COALESCE(v_req.penalties_total, 0) - COALESCE(v_req.earnings_total, 0)
  );
  v_new_debt := GREATEST(0, v_rider.debt + v_new_penalty_debt - v_reserved);

  UPDATE public.riders
     SET outstanding_penalty_debt = v_new_debt,
         total_settled = COALESCE(total_settled, 0) + v_req.cash_amount
   WHERE id = v_req.rider_id;

  IF v_reserved > 0 THEN
    INSERT INTO public.rider_debt_movements (
      rider_id, movement_type, amount, reason, settlement_id,
      recorded_by_role, recorded_at, balance_after
    ) VALUES (
      v_req.rider_id, 'settlement_earnings_deduction', v_reserved,
      'Settlement earnings deduction', v_req.id,
      COALESCE(NULLIF(btrim(p_confirmed_by), ''), 'owner'), v_now, v_new_debt
    )
    ON CONFLICT DO NOTHING;
  END IF;

  UPDATE public.rider_settlement_requests
     SET status = 'confirmed',
         confirmed_at = v_now,
         confirmed_by = COALESCE(p_confirmed_by, confirmed_by),
         notes = COALESCE(p_notes, notes),
         updated_at = v_now
   WHERE id = v_req.id;

  RETURN public.get_rider_settlement_request_snapshot(v_req.id);
END;
$$;

-- ── Authoritative position includes reserved and adjustable debt ───────────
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
    'debt_reserved', COALESCE((
      SELECT COALESCE(req.debt_reserved, req.debt_recovered, 0)
        FROM public.rider_settlement_requests req
       WHERE req.rider_id = p_rider_id AND req.status = 'pending'
       LIMIT 1
    ), 0),
    'debt_adjustable', GREATEST(0,
      COALESCE((SELECT r.outstanding_penalty_debt FROM public.riders r WHERE r.id = p_rider_id), 0)
      - COALESCE((
          SELECT COALESCE(req.debt_reserved, req.debt_recovered, 0)
            FROM public.rider_settlement_requests req
           WHERE req.rider_id = p_rider_id AND req.status = 'pending'
           LIMIT 1
        ), 0)
    ),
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

-- ── Owner positions include riders with debt movement history ──────────────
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
  UNION SELECT rider_id FROM public.rider_debt_movements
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

-- ── Post an owner debt adjustment (idempotent, serialized per rider) ───────
CREATE OR REPLACE FUNCTION public.record_rider_debt_adjustment(
  p_rider_id UUID,
  p_movement_type TEXT,
  p_amount NUMERIC,
  p_reason TEXT DEFAULT NULL,
  p_reference TEXT DEFAULT NULL,
  p_reference_kind TEXT DEFAULT NULL,
  p_reference_id UUID DEFAULT NULL,
  p_client_request_id TEXT DEFAULT NULL,
  p_recorded_by_role TEXT DEFAULT 'owner'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_request_id TEXT := NULLIF(btrim(COALESCE(p_client_request_id, '')), '');
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_reference TEXT := NULLIF(btrim(COALESCE(p_reference, '')), '');
  v_role TEXT := COALESCE(NULLIF(btrim(COALESCE(p_recorded_by_role, '')), ''), 'owner');
  v_debt NUMERIC := 0;
  v_reserved NUMERIC := 0;
  v_adjustable NUMERIC := 0;
  v_new_debt NUMERIC := 0;
  v_reduction NUMERIC := 0;
  v_existing public.rider_debt_movements%ROWTYPE;
  v_entry public.rider_debt_movements%ROWTYPE;
  v_original_entry_id UUID;
  v_settlement_id UUID;
  v_duplicate BOOLEAN := FALSE;
BEGIN
  IF p_rider_id IS NULL THEN
    RAISE EXCEPTION 'rider id is required';
  END IF;
  IF v_request_id IS NULL THEN
    RAISE EXCEPTION 'A client request id is required';
  END IF;

  SELECT COALESCE(outstanding_penalty_debt, 0)
    INTO v_debt
    FROM public.riders
   WHERE id = p_rider_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rider not found';
  END IF;

  SELECT COALESCE(SUM(COALESCE(req.debt_reserved, req.debt_recovered, 0)), 0)
    INTO v_reserved
    FROM public.rider_settlement_requests req
   WHERE req.rider_id = p_rider_id AND req.status = 'pending';
  v_adjustable := GREATEST(0, v_debt - v_reserved);

  SELECT * INTO v_existing
    FROM public.rider_debt_movements m
   WHERE m.rider_id = p_rider_id AND m.client_request_id = v_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'id', v_existing.id,
      'rider_id', v_existing.rider_id,
      'movement_type', v_existing.movement_type,
      'type', v_existing.movement_type,
      'amount', v_existing.amount,
      'signed_amount', CASE WHEN v_existing.movement_type = 'correction' THEN v_existing.amount ELSE -v_existing.amount END,
      'debt_delta', CASE WHEN v_existing.movement_type = 'correction' THEN v_existing.amount ELSE -v_existing.amount END,
      'reason', v_existing.reason,
      'reference', v_existing.reference,
      'reference_kind', v_existing.reference_kind,
      'reference_id', v_existing.reference_id,
      'settlement_id', v_existing.settlement_id,
      'original_entry_id', v_existing.original_entry_id,
      'recorded_by_role', v_existing.recorded_by_role,
      'recorded_at', v_existing.recorded_at,
      'client_request_id', v_existing.client_request_id,
      'balance_after', v_existing.balance_after,
      'running_balance', v_existing.balance_after,
      'duplicate', TRUE,
      'debt_outstanding', v_debt,
      'debt_reserved', v_reserved,
      'debt_adjustable', v_adjustable
    );
  END IF;

  IF p_movement_type IS NULL OR p_movement_type NOT IN ('repayment', 'waiver', 'correction') THEN
    RAISE EXCEPTION 'Unsupported debt adjustment type';
  END IF;

  IF p_amount IS NULL OR p_amount = 'NaN'::numeric THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF p_amount <> ROUND(p_amount, 2) THEN
    RAISE EXCEPTION 'Amount can have at most two decimal places';
  END IF;
  IF abs(p_amount) > 9999999999.99 THEN
    RAISE EXCEPTION 'Amount is too large';
  END IF;

  IF p_movement_type = 'repayment' THEN
    IF p_amount <= 0 THEN
      RAISE EXCEPTION 'Amount must be greater than zero';
    END IF;
  ELSIF p_movement_type = 'waiver' THEN
    IF p_amount <= 0 THEN
      RAISE EXCEPTION 'Amount must be greater than zero';
    END IF;
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'A reason is required to waive debt';
    END IF;
  ELSE
    IF p_amount = 0 THEN
      RAISE EXCEPTION 'Correction amount cannot be zero';
    END IF;
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'A reason is required to correct debt';
    END IF;
    IF p_reference_kind IS NULL OR p_reference_id IS NULL THEN
      RAISE EXCEPTION 'A correction requires a reference to an entry, penalty, or settlement';
    END IF;
  END IF;

  IF (p_reference_kind IS NULL) <> (p_reference_id IS NULL) THEN
    RAISE EXCEPTION 'A reference requires both a kind and an id';
  END IF;
  IF p_reference_kind IS NOT NULL THEN
    IF p_reference_kind NOT IN ('entry', 'penalty', 'settlement') THEN
      RAISE EXCEPTION 'Unsupported reference kind';
    END IF;
    IF p_reference_kind = 'entry' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.rider_debt_movements m
         WHERE m.id = p_reference_id AND m.rider_id = p_rider_id
      ) THEN
        RAISE EXCEPTION 'Referenced entry not found for this rider';
      END IF;
      v_original_entry_id := p_reference_id;
    ELSIF p_reference_kind = 'penalty' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.order_returns o
         WHERE o.id = p_reference_id AND o.rider_id = p_rider_id
      ) THEN
        RAISE EXCEPTION 'Referenced penalty not found for this rider';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM public.rider_settlement_requests req
         WHERE req.id = p_reference_id AND req.rider_id = p_rider_id
      ) AND NOT EXISTS (
        SELECT 1 FROM public.rider_settlements s
         WHERE s.id = p_reference_id AND s.rider_id = p_rider_id
      ) THEN
        RAISE EXCEPTION 'Referenced settlement not found for this rider';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.rider_settlement_requests req
         WHERE req.id = p_reference_id AND req.rider_id = p_rider_id
      ) THEN
        v_settlement_id := p_reference_id;
      END IF;
    END IF;
  END IF;

  IF p_movement_type IN ('repayment', 'waiver') THEN
    IF p_amount > v_debt THEN
      RAISE EXCEPTION 'Amount exceeds outstanding debt';
    END IF;
    IF p_amount > v_adjustable THEN
      RAISE EXCEPTION 'Amount exceeds adjustable debt. Confirm or cancel the pending settlement first.';
    END IF;
    v_new_debt := v_debt - p_amount;
  ELSIF p_amount > 0 THEN
    v_new_debt := v_debt + p_amount;
  ELSE
    v_reduction := abs(p_amount);
    IF v_reduction > v_debt THEN
      RAISE EXCEPTION 'Correction cannot reduce debt below zero';
    END IF;
    IF v_reduction > v_adjustable THEN
      RAISE EXCEPTION 'Amount exceeds adjustable debt. Confirm or cancel the pending settlement first.';
    END IF;
    v_new_debt := v_debt - v_reduction;
  END IF;

  UPDATE public.riders
     SET outstanding_penalty_debt = v_new_debt
   WHERE id = p_rider_id;

  INSERT INTO public.rider_debt_movements (
    rider_id, movement_type, amount, reason, reference, reference_kind,
    reference_id, settlement_id, original_entry_id, recorded_by_role,
    recorded_at, client_request_id, balance_after
  ) VALUES (
    p_rider_id, p_movement_type, p_amount, v_reason, v_reference,
    p_reference_kind, p_reference_id, v_settlement_id, v_original_entry_id,
    v_role, now(), v_request_id, v_new_debt
  ) RETURNING * INTO v_entry;

  v_duplicate := FALSE;
  v_debt := v_new_debt;
  v_adjustable := GREATEST(0, v_debt - v_reserved);

  RETURN jsonb_build_object(
    'id', v_entry.id,
    'rider_id', v_entry.rider_id,
    'movement_type', v_entry.movement_type,
    'type', v_entry.movement_type,
    'amount', v_entry.amount,
    'signed_amount', CASE WHEN v_entry.movement_type = 'correction' THEN v_entry.amount ELSE -v_entry.amount END,
    'debt_delta', CASE WHEN v_entry.movement_type = 'correction' THEN v_entry.amount ELSE -v_entry.amount END,
    'reason', v_entry.reason,
    'reference', v_entry.reference,
    'reference_kind', v_entry.reference_kind,
    'reference_id', v_entry.reference_id,
    'settlement_id', v_entry.settlement_id,
    'original_entry_id', v_entry.original_entry_id,
    'recorded_by_role', v_entry.recorded_by_role,
    'recorded_at', v_entry.recorded_at,
    'client_request_id', v_entry.client_request_id,
    'balance_after', v_entry.balance_after,
    'running_balance', v_entry.balance_after,
    'duplicate', v_duplicate,
    'debt_outstanding', v_debt,
    'debt_reserved', v_reserved,
    'debt_adjustable', v_adjustable
  );
END;
$$;

-- ── Read-only debt history shared by owner and rider surfaces ──────────────
CREATE OR REPLACE FUNCTION public.get_rider_debt_history(
  p_rider_id UUID,
  p_limit INTEGER DEFAULT 50,
  p_offset INTEGER DEFAULT 0
) RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
WITH
position AS (
  SELECT
    COALESCE((SELECT r.outstanding_penalty_debt FROM public.riders r WHERE r.id = p_rider_id), 0) AS balance,
    COALESCE((
      SELECT SUM(COALESCE(req.debt_reserved, req.debt_recovered, 0))
        FROM public.rider_settlement_requests req
       WHERE req.rider_id = p_rider_id AND req.status = 'pending'
    ), 0) AS reserved
),
root AS (
  SELECT balance, reserved, GREATEST(0, balance - reserved) AS adjustable FROM position
),
limited AS (
  SELECT m.*
    FROM public.rider_debt_movements m
   WHERE m.rider_id = p_rider_id
   ORDER BY m.recorded_at DESC, m.created_at DESC, m.id DESC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200))
   OFFSET GREATEST(0, COALESCE(p_offset, 0))
),
refs AS (
  SELECT jsonb_agg(jsonb_build_object(
    'kind', x.kind,
    'id', x.id,
    'label', x.label,
    'amount', x.amount,
    'at', x.at,
    'movement_type', x.movement_type
  ) ORDER BY x.at DESC NULLS LAST, x.id) AS items
  FROM (
    SELECT 'entry'::text AS kind,
           m.id,
           m.movement_type AS label,
           m.amount,
           m.recorded_at AS at,
           m.movement_type
      FROM public.rider_debt_movements m
     WHERE m.rider_id = p_rider_id
    UNION ALL
    SELECT 'penalty'::text AS kind,
           o.id,
           COALESCE(NULLIF(o.penalty_reason, ''), 'Penalty') AS label,
           o.penalty_amount AS amount,
           COALESCE(o.confirmed_at, o.created_at) AS at,
           NULL::text AS movement_type
      FROM public.order_returns o
     WHERE o.rider_id = p_rider_id AND o.penalty_amount > 0
    UNION ALL
    SELECT 'settlement'::text AS kind,
           req.id,
           ('Settlement ' || req.status) AS label,
           COALESCE(req.debt_recovered, 0) AS amount,
           req.created_at AS at,
           NULL::text AS movement_type
      FROM public.rider_settlement_requests req
     WHERE req.rider_id = p_rider_id
    UNION ALL
    SELECT 'settlement'::text AS kind,
           s.id,
           ('Legacy settlement ' || s.week_start::text) AS label,
           COALESCE(s.total_amount, 0) AS amount,
           COALESCE(s.settled_at, s.week_start::timestamp AT TIME ZONE 'Asia/Kolkata') AS at,
           NULL::text AS movement_type
      FROM public.rider_settlements s
     WHERE s.rider_id = p_rider_id
     ORDER BY at DESC NULLS LAST, id
     LIMIT 150
  ) x
)
SELECT jsonb_build_object(
  'rider_id', p_rider_id,
  'balance', root.balance,
  'debt_outstanding', root.balance,
  'debt_reserved', root.reserved,
  'debt_adjustable', root.adjustable,
  'total', (
    SELECT COUNT(*) FROM public.rider_debt_movements m WHERE m.rider_id = p_rider_id
  ),
  'movements', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', m.id,
      'rider_id', m.rider_id,
      'movement_type', m.movement_type,
      'type', m.movement_type,
      'amount', m.amount,
      'signed_amount', CASE WHEN m.movement_type = 'correction' THEN m.amount ELSE -m.amount END,
      'debt_delta', CASE WHEN m.movement_type = 'correction' THEN m.amount ELSE -m.amount END,
      'reason', m.reason,
      'reference', m.reference,
      'reference_kind', m.reference_kind,
      'reference_id', m.reference_id,
      'settlement_id', m.settlement_id,
      'original_entry_id', m.original_entry_id,
      'recorded_by_role', m.recorded_by_role,
      'recorded_at', m.recorded_at,
      'client_request_id', m.client_request_id,
      'balance_after', m.balance_after,
      'running_balance', m.balance_after
    ) ORDER BY m.recorded_at DESC, m.created_at DESC, m.id DESC)
    FROM limited m
  ), '[]'::jsonb),
  'references', COALESCE((SELECT items FROM refs), '[]'::jsonb)
)
FROM root;
$$;

-- ── Backfill earnings-deduction history for already-confirmed settlements ──
-- Additive historical fact derivation; original request/payment rows untouched.
INSERT INTO public.rider_debt_movements (
  rider_id, movement_type, amount, reason, settlement_id,
  recorded_by_role, recorded_at, balance_after
)
SELECT
  req.rider_id,
  'settlement_earnings_deduction',
  req.debt_recovered,
  'Settlement earnings deduction',
  req.id,
  COALESCE(NULLIF(btrim(req.confirmed_by), ''), 'owner'),
  COALESCE(req.confirmed_at, req.updated_at, req.created_at),
  GREATEST(0, COALESCE(req.debt_out, 0))
FROM public.rider_settlement_requests req
WHERE req.status = 'confirmed'
  AND COALESCE(req.debt_recovered, 0) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.rider_debt_movements m
     WHERE m.settlement_id = req.id
       AND m.movement_type = 'settlement_earnings_deduction'
  )
ON CONFLICT DO NOTHING;

-- ── Function grants ────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.guard_rider_debt_movement_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_rider_debt_adjustment(uuid, text, numeric, text, text, text, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_rider_debt_history(uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.record_rider_debt_adjustment(uuid, text, numeric, text, text, text, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.get_rider_debt_history(uuid, integer, integer)
  TO service_role;
