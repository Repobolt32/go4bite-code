-- Spec #225 workstream C (#244): align debt adjustment amounts with the
-- authoritative riders.outstanding_penalty_debt NUMERIC(10,2) ceiling so a
-- positive correction can never overflow the balance column. Additive,
-- restaurant-neutral function replacement only.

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
  IF abs(p_amount) > 99999999.99 THEN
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
    IF v_new_debt > 99999999.99 THEN
      RAISE EXCEPTION 'Amount is too large';
    END IF;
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

REVOKE ALL ON FUNCTION public.record_rider_debt_adjustment(uuid, text, numeric, text, text, text, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_rider_debt_adjustment(uuid, text, numeric, text, text, text, uuid, text, text)
  TO service_role;
