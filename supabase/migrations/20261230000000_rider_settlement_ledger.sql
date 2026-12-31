-- Spec #219 Phase 1 (ticket #220): authoritative rider settlement ledger.
-- Additive and restaurant-neutral. Introduces immutable earning facts,
-- explicit reservation/confirmation settlement records, earning/penalty/debt
-- allocations and one payment record per confirmed settlement, plus the
-- trigger capture and atomic RPCs used by both owner and rider surfaces.

-- ── Immutable earning facts ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.rider_earnings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  restaurant_id UUID,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('delivery', 'cancelled_after_pickup', 'return_leg')),
  source_id UUID NOT NULL,
  order_id UUID,
  order_return_id UUID,
  batch_id UUID,
  earned_at TIMESTAMPTZ,
  amount NUMERIC(10,2) CHECK (amount IS NULL OR amount >= 0),
  base_pay NUMERIC(10,2) CHECK (base_pay IS NULL OR base_pay >= 0),
  return_pay NUMERIC(10,2) CHECK (return_pay IS NULL OR return_pay >= 0),
  peak_pay NUMERIC(10,2) CHECK (peak_pay IS NULL OR peak_pay >= 0),
  components_known BOOLEAN NOT NULL DEFAULT true,
  needs_review BOOLEAN NOT NULL DEFAULT false,
  review_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rider_earnings_source_unique UNIQUE (source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_rider_earnings_rider_earned
  ON public.rider_earnings (rider_id, earned_at);
CREATE INDEX IF NOT EXISTS idx_rider_earnings_rider_source
  ON public.rider_earnings (rider_id, source_kind);
CREATE INDEX IF NOT EXISTS idx_rider_earnings_order
  ON public.rider_earnings (order_id) WHERE order_id IS NOT NULL;

-- ── Settlement reservations / confirmations ───────────────────────────────
CREATE TABLE IF NOT EXISTS public.rider_settlement_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  restaurant_id UUID,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  earnings_total NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (earnings_total >= 0),
  penalties_total NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (penalties_total >= 0),
  debt_in NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (debt_in >= 0),
  debt_recovered NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (debt_recovered >= 0),
  debt_out NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (debt_out >= 0),
  cash_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (cash_amount >= 0),
  notes TEXT,
  origin TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'legacy_cutover')),
  legacy_settlement_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,
  confirmed_by TEXT,
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT rider_settlement_requests_confirmed_fields CHECK (
    (status = 'confirmed') = (confirmed_at IS NOT NULL)
  ),
  CONSTRAINT rider_settlement_requests_cancelled_fields CHECK (
    (status = 'cancelled') = (cancelled_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_settlement_pending
  ON public.rider_settlement_requests (rider_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_settlement_legacy_source
  ON public.rider_settlement_requests (legacy_settlement_id) WHERE legacy_settlement_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rider_settlement_requests_rider_created
  ON public.rider_settlement_requests (rider_id, created_at DESC);

-- ── Allocations ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.rider_settlement_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id UUID NOT NULL REFERENCES public.rider_settlement_requests(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('earning', 'penalty', 'debt_recovery')),
  earning_id UUID REFERENCES public.rider_earnings(id) ON DELETE RESTRICT,
  penalty_return_id UUID REFERENCES public.order_returns(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rider_settlement_allocations_shape CHECK (
    (kind = 'earning' AND earning_id IS NOT NULL AND penalty_return_id IS NULL)
    OR (kind = 'penalty' AND penalty_return_id IS NOT NULL AND earning_id IS NULL)
    OR (kind = 'debt_recovery' AND earning_id IS NULL AND penalty_return_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_settlement_allocation_earning
  ON public.rider_settlement_allocations (earning_id) WHERE earning_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_settlement_allocation_penalty
  ON public.rider_settlement_allocations (penalty_return_id) WHERE penalty_return_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_rider_settlement_allocation_debt
  ON public.rider_settlement_allocations (settlement_id) WHERE kind = 'debt_recovery';
CREATE INDEX IF NOT EXISTS idx_rider_settlement_allocations_settlement
  ON public.rider_settlement_allocations (settlement_id);

-- ── Confirmed payments (one per confirmed settlement) ─────────────────────
CREATE TABLE IF NOT EXISTS public.rider_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id UUID NOT NULL UNIQUE REFERENCES public.rider_settlement_requests(id) ON DELETE RESTRICT,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rider_payments_rider_confirmed
  ON public.rider_payments (rider_id, confirmed_at DESC);

-- Penalty reservation marker so a pending settlement owns its penalties.
ALTER TABLE public.order_returns
  ADD COLUMN IF NOT EXISTS penalty_reserved_settlement_id UUID
    REFERENCES public.rider_settlement_requests(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_order_returns_reserved_penalty
  ON public.order_returns (penalty_reserved_settlement_id)
  WHERE penalty_reserved_settlement_id IS NOT NULL;

-- ── RLS / grants: service-role only (financial data) ──────────────────────
ALTER TABLE public.rider_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_settlement_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_settlement_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role manages rider_earnings" ON public.rider_earnings;
CREATE POLICY "Service role manages rider_earnings"
  ON public.rider_earnings FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Service role manages rider_settlement_requests" ON public.rider_settlement_requests;
CREATE POLICY "Service role manages rider_settlement_requests"
  ON public.rider_settlement_requests FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Service role manages rider_settlement_allocations" ON public.rider_settlement_allocations;
CREATE POLICY "Service role manages rider_settlement_allocations"
  ON public.rider_settlement_allocations FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Service role manages rider_payments" ON public.rider_payments;
CREATE POLICY "Service role manages rider_payments"
  ON public.rider_payments FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

REVOKE ALL ON TABLE public.rider_earnings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.rider_settlement_requests FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.rider_settlement_allocations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.rider_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rider_earnings TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rider_settlement_requests TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rider_settlement_allocations TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rider_payments TO service_role;

-- ── Immutability of recorded financial facts ──────────────────────────────
CREATE OR REPLACE FUNCTION public.guard_rider_earning_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
         SELECT 1 FROM public.rider_settlement_allocations a WHERE a.earning_id = OLD.id
       )
       OR EXISTS (
         SELECT 1 FROM public.rider_settlement_requests req WHERE req.rider_id = OLD.rider_id
       )
       OR EXISTS (
         SELECT 1 FROM public.rider_payments pay WHERE pay.rider_id = OLD.rider_id
       ) THEN
      RAISE EXCEPTION 'rider_earnings records with settlement history are immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.rider_id IS DISTINCT FROM OLD.rider_id
    OR NEW.restaurant_id IS DISTINCT FROM OLD.restaurant_id
    OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
    OR NEW.source_id IS DISTINCT FROM OLD.source_id
    OR NEW.order_id IS DISTINCT FROM OLD.order_id
    OR NEW.order_return_id IS DISTINCT FROM OLD.order_return_id
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.earned_at IS DISTINCT FROM OLD.earned_at
    OR NEW.amount IS DISTINCT FROM OLD.amount
    OR NEW.base_pay IS DISTINCT FROM OLD.base_pay
    OR NEW.return_pay IS DISTINCT FROM OLD.return_pay
    OR NEW.peak_pay IS DISTINCT FROM OLD.peak_pay
    OR NEW.components_known IS DISTINCT FROM OLD.components_known
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.needs_review = true AND NEW.needs_review = false)
    OR (OLD.needs_review = NEW.needs_review AND NEW.review_reason IS DISTINCT FROM OLD.review_reason)
  ) THEN
    RAISE EXCEPTION 'rider_earnings financial facts are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_rider_earning_immutable ON public.rider_earnings;
CREATE TRIGGER trg_guard_rider_earning_immutable
  BEFORE UPDATE OR DELETE ON public.rider_earnings
  FOR EACH ROW EXECUTE FUNCTION public.guard_rider_earning_immutable();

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
    OR NEW.cash_amount IS DISTINCT FROM OLD.cash_amount
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR OLD.status <> 'pending'
  ) THEN
    RAISE EXCEPTION 'recorded rider settlement requests are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_rider_settlement_request_immutable ON public.rider_settlement_requests;
CREATE TRIGGER trg_guard_rider_settlement_request_immutable
  BEFORE UPDATE OR DELETE ON public.rider_settlement_requests
  FOR EACH ROW EXECUTE FUNCTION public.guard_rider_settlement_request_immutable();

CREATE OR REPLACE FUNCTION public.guard_rider_payment_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'recorded rider payments are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_rider_payment_immutable ON public.rider_payments;
CREATE TRIGGER trg_guard_rider_payment_immutable
  BEFORE UPDATE OR DELETE ON public.rider_payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_rider_payment_immutable();

CREATE OR REPLACE FUNCTION public.guard_rider_allocation_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT r.status INTO v_status
      FROM public.rider_settlement_requests r
     WHERE r.id = OLD.settlement_id;
    IF v_status = 'confirmed' THEN
      RAISE EXCEPTION 'confirmed settlement allocations are immutable';
    END IF;
    IF current_setting('app.rider_settlement_cancel_id', true) IS DISTINCT FROM OLD.settlement_id::text THEN
      RAISE EXCEPTION 'settlement allocations can only be deleted by cancelling their pending settlement';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'recorded rider settlement allocations are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_rider_allocation_immutable ON public.rider_settlement_allocations;
CREATE TRIGGER trg_guard_rider_allocation_immutable
  BEFORE UPDATE OR DELETE ON public.rider_settlement_allocations
  FOR EACH ROW EXECUTE FUNCTION public.guard_rider_allocation_immutable();

-- ── Event capture triggers ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.capture_order_earning_fact()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_earned_at TIMESTAMPTZ;
  v_missing_at BOOLEAN := false;
BEGIN
  IF NEW.order_status = 'delivered' AND NEW.rider_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.order_status IS DISTINCT FROM 'delivered') THEN
    v_earned_at := NEW.delivered_at;
    IF v_earned_at IS NULL THEN
      v_missing_at := true;
    END IF;
    INSERT INTO public.rider_earnings (
      rider_id, restaurant_id, source_kind, source_id, order_id, batch_id,
      earned_at, amount, base_pay, return_pay, peak_pay, components_known,
      needs_review, review_reason
    ) VALUES (
      NEW.rider_id, NEW.restaurant_id, 'delivery', NEW.id, NEW.id, NEW.batch_id,
      v_earned_at, NEW.rider_earning, NEW.rider_base_pay, NEW.rider_return_pay, NEW.rider_peak_pay,
      (NEW.rider_base_pay IS NOT NULL AND NEW.rider_return_pay IS NOT NULL AND NEW.rider_peak_pay IS NOT NULL),
      NEW.rider_earning IS NULL OR v_missing_at,
      CASE
        WHEN NEW.rider_earning IS NULL AND v_missing_at THEN 'missing earning amount and earned instant'
        WHEN NEW.rider_earning IS NULL THEN 'missing earning amount'
        WHEN v_missing_at THEN 'missing earned instant'
        ELSE NULL
      END
    )
    ON CONFLICT (source_kind, source_id) DO NOTHING;
  ELSIF NEW.order_status = 'cancelled' AND NEW.rider_id IS NOT NULL
        AND NEW.cancellation_stage IS NOT NULL
        AND (TG_OP = 'INSERT' OR OLD.order_status IS DISTINCT FROM 'cancelled') THEN
    IF TG_OP = 'UPDATE' THEN
      v_earned_at := now();
    ELSE
      v_earned_at := COALESCE(NEW.updated_at, now());
    END IF;
    INSERT INTO public.rider_earnings (
      rider_id, restaurant_id, source_kind, source_id, order_id, batch_id,
      earned_at, amount, base_pay, return_pay, peak_pay, components_known,
      needs_review, review_reason
    ) VALUES (
      NEW.rider_id, NEW.restaurant_id, 'cancelled_after_pickup', NEW.id, NEW.id, NEW.batch_id,
      v_earned_at, NEW.rider_earning, NEW.rider_base_pay, NEW.rider_return_pay, NEW.rider_peak_pay,
      (NEW.rider_base_pay IS NOT NULL AND NEW.rider_return_pay IS NOT NULL AND NEW.rider_peak_pay IS NOT NULL),
      NEW.rider_earning IS NULL,
      CASE WHEN NEW.rider_earning IS NULL THEN 'missing earning amount' ELSE NULL END
    )
    ON CONFLICT (source_kind, source_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_capture_order_earning_fact ON public.orders;
CREATE TRIGGER trg_capture_order_earning_fact
  AFTER INSERT OR UPDATE OF order_status, rider_id, rider_earning,
    rider_base_pay, rider_return_pay, rider_peak_pay, delivered_at,
    cancellation_stage, cancelled_by, batch_id
  ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.capture_order_earning_fact();

CREATE OR REPLACE FUNCTION public.capture_return_earning_fact()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_earned_at TIMESTAMPTZ;
BEGIN
  IF NEW.status = 'returned' AND NEW.rider_id IS NOT NULL
     AND NEW.return_leg_earning IS NOT NULL AND NEW.return_leg_earning > 0
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'returned') THEN
    v_earned_at := COALESCE(NEW.confirmed_at, NEW.handed_back_at);
    INSERT INTO public.rider_earnings (
      rider_id, restaurant_id, source_kind, source_id, order_id, order_return_id,
      batch_id, earned_at, amount, base_pay, return_pay, peak_pay,
      components_known, needs_review, review_reason
    ) VALUES (
      NEW.rider_id, NEW.restaurant_id, 'return_leg', NEW.id, NEW.order_id, NEW.id,
      NEW.batch_id, v_earned_at, NEW.return_leg_earning, NULL, NEW.return_leg_earning, NULL,
      true,
      v_earned_at IS NULL,
      CASE WHEN v_earned_at IS NULL THEN 'missing earned instant' ELSE NULL END
    )
    ON CONFLICT (source_kind, source_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_capture_return_earning_fact ON public.order_returns;
CREATE TRIGGER trg_capture_return_earning_fact
  AFTER INSERT OR UPDATE OF status, return_leg_earning, confirmed_at, handed_back_at, rider_id
  ON public.order_returns
  FOR EACH ROW EXECUTE FUNCTION public.capture_return_earning_fact();

-- ── Snapshot helper ────────────────────────────────────────────────────────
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

-- ── Reserve / cancel / confirm RPCs ────────────────────────────────────────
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

  -- Lock the rider row: serializes reservation/confirmation/cancellation for
  -- this rider across devices and processes.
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

  -- Eligibility cutoff: finalized, known earnings not already allocated.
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

CREATE OR REPLACE FUNCTION public.cancel_rider_settlement(
  p_settlement_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req RECORD;
BEGIN
  SELECT * INTO v_req
    FROM public.rider_settlement_requests
   WHERE id = p_settlement_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settlement not found';
  END IF;

  IF v_req.status = 'confirmed' THEN
    RAISE EXCEPTION 'cannot cancel a confirmed settlement';
  END IF;
  IF v_req.status = 'cancelled' THEN
    RETURN public.get_rider_settlement_request_snapshot(v_req.id);
  END IF;

  PERFORM id FROM public.riders WHERE id = v_req.rider_id FOR UPDATE;

  UPDATE public.order_returns
     SET penalty_reserved_settlement_id = NULL
   WHERE penalty_reserved_settlement_id = v_req.id;

  PERFORM set_config('app.rider_settlement_cancel_id', v_req.id::text, true);
  DELETE FROM public.rider_settlement_allocations WHERE settlement_id = v_req.id;
  PERFORM set_config('app.rider_settlement_cancel_id', '', true);

  UPDATE public.rider_settlement_requests
     SET status = 'cancelled', cancelled_at = now(), updated_at = now()
   WHERE id = v_req.id;

  RETURN public.get_rider_settlement_request_snapshot(v_req.id);
END;
$$;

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
  IF v_rider.debt <> v_req.debt_in THEN
    RAISE EXCEPTION 'rider debt changed since reservation; cancel and reserve again';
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

  UPDATE public.riders
     SET outstanding_penalty_debt = v_req.debt_out,
         total_settled = COALESCE(total_settled, 0) + v_req.cash_amount
   WHERE id = v_req.rider_id;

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

-- ── Read RPCs ──────────────────────────────────────────────────────────────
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
         AND o.penalty_applied_at IS NULL AND o.penalty_reserved_settlement_id IS NULL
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
           AND o.penalty_applied_at IS NULL AND o.penalty_reserved_settlement_id IS NULL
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

CREATE OR REPLACE FUNCTION public.get_rider_ledger_entries(
  p_rider_id UUID,
  p_limit INTEGER DEFAULT 20,
  p_offset INTEGER DEFAULT 0,
  p_start TIMESTAMPTZ DEFAULT NULL,
  p_end TIMESTAMPTZ DEFAULT NULL
) RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
WITH scoped AS (
  SELECT e.*
    FROM public.rider_earnings e
   WHERE e.rider_id = p_rider_id
     AND (p_start IS NULL OR e.earned_at >= p_start)
     AND (p_end IS NULL OR e.earned_at < p_end)
),
joined AS (
  SELECT s.*,
         a.settlement_id,
         req.status AS settlement_status,
         req.confirmed_at AS settlement_confirmed_at,
         o.friendly_id AS order_friendly_id
    FROM scoped s
    LEFT JOIN public.rider_settlement_allocations a
      ON a.earning_id = s.id AND a.kind = 'earning'
    LEFT JOIN public.rider_settlement_requests req ON req.id = a.settlement_id
    LEFT JOIN public.orders o ON o.id = s.order_id
)
SELECT jsonb_build_object(
  'total', (SELECT COUNT(*) FROM scoped),
  'entries', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', j.id,
      'source_kind', j.source_kind,
      'source_id', j.source_id,
      'order_id', j.order_id,
      'reference', j.order_friendly_id,
      'earned_at', j.earned_at,
      'amount', j.amount,
      'base_pay', j.base_pay,
      'return_pay', j.return_pay,
      'peak_pay', j.peak_pay,
      'components_known', j.components_known,
      'needs_review', j.needs_review,
      'review_reason', j.review_reason,
      'settlement_id', j.settlement_id,
      'status', CASE
        WHEN j.needs_review OR j.amount IS NULL THEN 'held'
        WHEN j.settlement_id IS NULL THEN 'outstanding'
        WHEN j.settlement_status = 'confirmed' THEN 'paid'
        WHEN j.settlement_status = 'pending' THEN 'pending'
        ELSE 'outstanding'
      END,
      'paid_at', j.settlement_confirmed_at
    ) ORDER BY j.earned_at DESC NULLS LAST, j.created_at DESC, j.id DESC)
    FROM (
      SELECT * FROM joined
       ORDER BY earned_at DESC NULLS LAST, created_at DESC, id DESC
       LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
      OFFSET GREATEST(0, COALESCE(p_offset, 0))
    ) j
  ), '[]'::jsonb)
);
$$;

CREATE OR REPLACE FUNCTION public.get_rider_earning_activity_summary(
  p_rider_id UUID,
  p_start DATE,
  p_end DATE
) RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
WITH bounds AS (
  SELECT (p_start::timestamp AT TIME ZONE 'Asia/Kolkata') AS start_ts,
         ((p_end + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') AS end_ts
),
days AS (
  SELECT generate_series(p_start, p_end, interval '1 day')::date AS d
),
facts AS (
  SELECT (e.earned_at AT TIME ZONE 'Asia/Kolkata')::date AS d,
         e.source_kind,
         COALESCE(e.amount, 0) AS amount
    FROM public.rider_earnings e, bounds b
   WHERE e.rider_id = p_rider_id
     AND e.earned_at >= b.start_ts AND e.earned_at < b.end_ts
),
pens AS (
  SELECT (o.confirmed_at AT TIME ZONE 'Asia/Kolkata')::date AS d,
         COALESCE(o.penalty_amount, 0) AS penalty
    FROM public.order_returns o, bounds b
   WHERE o.rider_id = p_rider_id
     AND o.status IN ('returned', 'force_closed')
     AND o.confirmed_at >= b.start_ts AND o.confirmed_at < b.end_ts
),
agg AS (
  SELECT d,
         COALESCE(SUM(amount) FILTER (WHERE source_kind = 'delivery'), 0) AS delivered,
         COALESCE(SUM(amount) FILTER (WHERE source_kind = 'cancelled_after_pickup'), 0) AS cancelled,
         COALESCE(SUM(amount) FILTER (WHERE source_kind = 'return_leg'), 0) AS other,
         COUNT(*) FILTER (WHERE source_kind = 'delivery') AS deliveries
    FROM facts
   GROUP BY d
),
pen_agg AS (
  SELECT d, SUM(penalty) AS penalty FROM pens GROUP BY d
)
SELECT jsonb_build_object(
  'days', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'date', d.d,
      'deliveredEarnings', COALESCE(a.delivered, 0),
      'cancelledEarnings', COALESCE(a.cancelled, 0),
      'otherEarnings', COALESCE(a.other, 0),
      'penaltyTotal', COALESCE(p.penalty, 0),
      'netTotal', COALESCE(a.delivered, 0) + COALESCE(a.cancelled, 0) + COALESCE(a.other, 0) - COALESCE(p.penalty, 0),
      'deliveries', COALESCE(a.deliveries, 0)
    ) ORDER BY d.d)
    FROM days d
    LEFT JOIN agg a ON a.d = d.d
    LEFT JOIN pen_agg p ON p.d = d.d
  ), '[]'::jsonb)
);
$$;

CREATE OR REPLACE FUNCTION public.get_rider_payment_history(
  p_rider_id UUID,
  p_limit INTEGER DEFAULT 20,
  p_offset INTEGER DEFAULT 0
) RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
SELECT jsonb_build_object(
  'total', (
    SELECT COUNT(*)
      FROM public.rider_payments p
      JOIN public.rider_settlement_requests r ON r.id = p.settlement_id
     WHERE p.rider_id = p_rider_id AND r.status = 'confirmed'
  ),
  'payments', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', p.id,
      'settlement_id', r.id,
      'amount', p.amount,
      'confirmed_at', p.confirmed_at,
      'confirmed_by', p.confirmed_by,
      'notes', r.notes,
      'origin', r.origin,
      'earnings_total', r.earnings_total,
      'penalties_total', r.penalties_total,
      'debt_in', r.debt_in,
      'debt_recovered', r.debt_recovered,
      'debt_out', r.debt_out,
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
    ) ORDER BY p.confirmed_at DESC, p.id DESC)
    FROM (
      SELECT p.*
        FROM public.rider_payments p
        JOIN public.rider_settlement_requests r ON r.id = p.settlement_id
       WHERE p.rider_id = p_rider_id AND r.status = 'confirmed'
       ORDER BY p.confirmed_at DESC, p.id DESC
       LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
       OFFSET GREATEST(0, COALESCE(p_offset, 0))
    ) p
    JOIN public.rider_settlement_requests r ON r.id = p.settlement_id
  ), '[]'::jsonb)
);
$$;

-- ── Function grants ────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.get_rider_settlement_request_snapshot(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_rider_settlement(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_rider_settlement(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_rider_settlement(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_rider_settlement_position(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_rider_settlement_positions(timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_rider_ledger_entries(uuid, integer, integer, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_rider_earning_activity_summary(uuid, date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_rider_payment_history(uuid, integer, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_rider_settlement_request_snapshot(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_rider_settlement(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cancel_rider_settlement(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_rider_settlement(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_rider_settlement_position(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_rider_settlement_positions(timestamptz, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_rider_ledger_entries(uuid, integer, integer, timestamptz, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_rider_earning_activity_summary(uuid, date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_rider_payment_history(uuid, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION public.capture_order_earning_fact() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.capture_return_earning_fact() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_rider_earning_immutable() FROM PUBLIC, anon, authenticated;
