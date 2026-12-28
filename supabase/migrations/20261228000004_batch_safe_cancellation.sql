-- Spec #208 / Ticket #214: batch-safe cancellation and solo survivor restoration.
--
-- Additive only. Legacy batch RPCs (join_batch, join_batch_held_pair,
-- verify_pickup_code, dispatch_pickup_order, dissolve_batch) remain intact
-- until the contract ticket (#216).
--
-- Adds cancel_order_batch_cleanup for genuine customer/owner/admin
-- cancellation (and delivered-order cleanup) before and after partial pickup:
--   * locks the target order and same-batch members in id order, then the
--     batch row (same lock order as acceptance/pickup verification)
--   * is an idempotent no-op when membership was already cleared
--   * refuses an active target (invalid_state) or missing order; never
--     changes the target's status, cancellation/refund fields, earnings,
--     order_returns row, or return OTP
--   * clears batch_id/batch_index for every member, applies precomputed solo
--     metrics to the single surviving active parcel only (excluding cancelled
--     and delivered members), and deletes the batch row after clearing
--     memberships (FK RESTRICT)
--   * lets pre-pickup survivors stay collectable and post-pickup survivors
--     (including out_for_delivery with pickup proof) stay deliverable without
--     the sequential stop-2 guard blocking them
--   * never rewrites delivered or cancelled order earnings

CREATE OR REPLACE FUNCTION public.cancel_order_batch_cleanup(
  p_order_id UUID,
  p_survivor_earning NUMERIC DEFAULT NULL,
  p_survivor_base_pay NUMERIC DEFAULT NULL,
  p_survivor_return_pay NUMERIC DEFAULT NULL,
  p_survivor_duration_seconds INTEGER DEFAULT NULL,
  p_survivor_eta_minutes INTEGER DEFAULT NULL
) RETURNS TABLE (
  ok BOOLEAN,
  reason TEXT,
  survivor_order_id UUID,
  batch_deleted BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_seed_batch_id UUID;
  v_batch_id UUID;
  v_status TEXT;
  v_survivor_id UUID;
  v_batch_existed BOOLEAN := false;
BEGIN
  IF p_order_id IS NULL THEN
    RETURN QUERY SELECT false, 'invalid_request'::text, NULL::UUID, false;
    RETURN;
  END IF;

  IF (p_survivor_earning IS NOT NULL AND p_survivor_earning < 0)
     OR (p_survivor_base_pay IS NOT NULL AND p_survivor_base_pay < 0)
     OR (p_survivor_return_pay IS NOT NULL AND p_survivor_return_pay < 0)
     OR (p_survivor_duration_seconds IS NOT NULL AND p_survivor_duration_seconds < 0)
     OR (p_survivor_eta_minutes IS NOT NULL AND p_survivor_eta_minutes < 0) THEN
    RETURN QUERY SELECT false, 'invalid_payout'::text, NULL::UUID, false;
    RETURN;
  END IF;

  -- Discover the batch (if any) before locking so all members are locked in
  -- deterministic id order (matches accept_second_order_batch and pickup RPCs).
  SELECT o.batch_id
    INTO v_seed_batch_id
    FROM public.orders o
   WHERE o.id = p_order_id;

  PERFORM 1
    FROM public.orders o
   WHERE o.id = p_order_id
      OR (v_seed_batch_id IS NOT NULL AND o.batch_id = v_seed_batch_id)
   ORDER BY o.id
   FOR UPDATE;

  SELECT o.batch_id, o.order_status
    INTO v_batch_id, v_status
    FROM public.orders o
   WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'not_found'::text, NULL::UUID, false;
    RETURN;
  END IF;

  -- If membership changed before our lock, lock the current members too.
  IF v_batch_id IS NOT NULL AND v_batch_id IS DISTINCT FROM v_seed_batch_id THEN
    PERFORM 1
      FROM public.orders o
     WHERE o.batch_id = v_batch_id
     ORDER BY o.id
     FOR UPDATE;
  END IF;

  IF v_batch_id IS NULL THEN
    RETURN QUERY SELECT true, 'already_separated'::text, NULL::UUID, false;
    RETURN;
  END IF;

  IF v_status NOT IN ('cancelled', 'delivered') THEN
    RETURN QUERY SELECT false, 'invalid_state'::text, NULL::UUID, false;
    RETURN;
  END IF;

  -- Lock the batch row after orders (consistent lock order). Existing batch
  -- row is deleted after memberships are cleared (orders FK is RESTRICT).
  PERFORM 1 FROM public.batches b WHERE b.id = v_batch_id FOR UPDATE;
  v_batch_existed := FOUND;

  -- Only an active sibling is eligible for solo restoration. Cancelled and
  -- delivered members never have earnings rewritten by cleanup.
  SELECT o.id
    INTO v_survivor_id
    FROM public.orders o
   WHERE o.batch_id = v_batch_id
     AND o.id <> p_order_id
     AND o.order_status NOT IN ('cancelled', 'delivered')
   ORDER BY o.id
   LIMIT 1;

  UPDATE public.orders o
     SET batch_id = NULL,
         batch_index = NULL
   WHERE o.batch_id = v_batch_id;

  IF v_survivor_id IS NOT NULL THEN
    UPDATE public.orders o
       SET rider_earning = COALESCE(p_survivor_earning, o.rider_earning),
           rider_base_pay = COALESCE(p_survivor_base_pay, o.rider_base_pay),
           rider_return_pay = COALESCE(p_survivor_return_pay, o.rider_return_pay),
           duration_seconds = COALESCE(p_survivor_duration_seconds, o.duration_seconds),
           eta_minutes = COALESCE(p_survivor_eta_minutes, o.eta_minutes)
     WHERE o.id = v_survivor_id
       AND o.order_status NOT IN ('cancelled', 'delivered');
  END IF;

  IF v_batch_existed THEN
    DELETE FROM public.batches b WHERE b.id = v_batch_id;
  END IF;

  RETURN QUERY SELECT
    true,
    'separated'::text,
    v_survivor_id,
    v_batch_existed;
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_order_batch_cleanup(
  UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_order_batch_cleanup(
  UUID, NUMERIC, NUMERIC, NUMERIC, INTEGER, INTEGER
) TO service_role;
