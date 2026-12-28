-- Spec #208 / Ticket #210: per-parcel pickup verification and owner dispatch.
--
-- Expands the batch-wide RPCs with per-parcel functions. The legacy
-- verify_pickup_code / dispatch_pickup_order functions stay intact for the
-- expand window; callers migrate to the per-parcel names below.
--
-- Contract:
--   * verify_order_pickup_code(p_order_id, p_rider_id)
--       - Validates the parcel belongs to the rider and is ready/uncollected.
--       - Only the selected parcel's pickup code gates the transition
--         (closed/locked checked for that order only).
--       - Marks only that parcel out_for_delivery, stamps pickup_otp_verified_at,
--         and sets rider_started_at to the earliest non-null pickup start among
--         the rider's parcels in the same batch (or now when first).
--       - Closes only that parcel's pickup code.
--       - Repeat calls on a collected/delivered parcel return dispatched=true
--         with reason='already_collected' and write nothing.
--   * dispatch_order_pickup(p_order_id, p_dispatched_by)
--       - Same per-parcel transition for owner visual-code dispatch.
--       - Does not require or inspect a batch sibling; stale batch metadata
--         never blocks.
--       - Repeat calls on a collected/delivered parcel return dispatched=true
--         with reason='already_collected' and write nothing.
--
-- Both lock the selected order and any same-batch orders in id order to keep
-- concurrent per-parcel verifications deterministic and preserve the earliest
-- rider_started_at timestamp.

CREATE OR REPLACE FUNCTION public.verify_order_pickup_code(
  p_order_id UUID,
  p_rider_id UUID
) RETURNS TABLE (order_id UUID, dispatched BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_id UUID;
  v_rider_id UUID;
  v_status TEXT;
  v_verified_at TIMESTAMPTZ;
  v_earliest_started_at TIMESTAMPTZ;
BEGIN
  SELECT o.batch_id
    INTO v_batch_id
    FROM public.orders o
   WHERE o.id = p_order_id;

  PERFORM 1
    FROM public.orders o
   WHERE o.id = p_order_id
      OR (v_batch_id IS NOT NULL AND o.batch_id = v_batch_id)
   ORDER BY o.id
   FOR UPDATE;

  SELECT o.batch_id, o.rider_id, o.order_status, o.pickup_otp_verified_at
    INTO v_batch_id, v_rider_id, v_status, v_verified_at
    FROM public.orders o
   WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'not_found'::text;
    RETURN;
  END IF;

  IF v_rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT p_order_id, false, 'not_assigned'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL AND v_status IN ('out_for_delivery', 'delivered') THEN
    RETURN QUERY SELECT p_order_id, true, 'already_collected'::text;
    RETURN;
  END IF;

  IF v_status <> 'ready' THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, false, 'conflict'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_pickup_codes c
     WHERE c.order_id = p_order_id
       AND c.closed_at IS NOT NULL
  ) THEN
    RETURN QUERY SELECT p_order_id, false, 'code_closed'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.order_pickup_codes c
     WHERE c.order_id = p_order_id
       AND c.locked_until IS NOT NULL
       AND c.locked_until > now()
  ) THEN
    RETURN QUERY SELECT p_order_id, false, 'code_locked'::text;
    RETURN;
  END IF;

  SELECT MIN(o.rider_started_at)
    INTO v_earliest_started_at
    FROM public.orders o
   WHERE v_batch_id IS NOT NULL
     AND o.batch_id = v_batch_id
     AND o.id <> p_order_id
     AND o.rider_id = p_rider_id
     AND o.rider_started_at IS NOT NULL;

  UPDATE public.orders o
     SET order_status = 'out_for_delivery',
         pickup_otp_verified_at = now(),
         rider_started_at = COALESCE(LEAST(o.rider_started_at, v_earliest_started_at, now()), now()),
         manual_dispatch = false,
         manual_dispatch_note = 'Rider verified pickup code'
   WHERE o.id = p_order_id
     AND o.order_status = 'ready'
     AND o.pickup_otp_verified_at IS NULL;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  UPDATE public.order_pickup_codes c
     SET closed_at = now(),
         closed_reason = 'dispatched',
         closed_by = 'rider'
   WHERE c.order_id = p_order_id
     AND c.closed_at IS NULL;

  RETURN QUERY SELECT p_order_id, true, 'dispatched'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.verify_order_pickup_code(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_order_pickup_code(UUID, UUID)
  TO service_role;

CREATE OR REPLACE FUNCTION public.dispatch_order_pickup(
  p_order_id UUID,
  p_dispatched_by TEXT DEFAULT 'owner'
) RETURNS TABLE (order_id UUID, dispatched BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch_id UUID;
  v_rider_id UUID;
  v_status TEXT;
  v_verified_at TIMESTAMPTZ;
  v_earliest_started_at TIMESTAMPTZ;
BEGIN
  SELECT o.batch_id
    INTO v_batch_id
    FROM public.orders o
   WHERE o.id = p_order_id;

  PERFORM 1
    FROM public.orders o
   WHERE o.id = p_order_id
      OR (v_batch_id IS NOT NULL AND o.batch_id = v_batch_id)
   ORDER BY o.id
   FOR UPDATE;

  SELECT o.batch_id, o.rider_id, o.order_status, o.pickup_otp_verified_at
    INTO v_batch_id, v_rider_id, v_status, v_verified_at
    FROM public.orders o
   WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'not_found'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL AND v_status IN ('out_for_delivery', 'delivered') THEN
    RETURN QUERY SELECT p_order_id, true, 'already_collected'::text;
    RETURN;
  END IF;

  IF v_status <> 'ready' THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  IF v_verified_at IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, false, 'conflict'::text;
    RETURN;
  END IF;

  IF v_rider_id IS NOT NULL THEN
    SELECT MIN(o.rider_started_at)
      INTO v_earliest_started_at
      FROM public.orders o
     WHERE v_batch_id IS NOT NULL
       AND o.batch_id = v_batch_id
       AND o.id <> p_order_id
       AND o.rider_id = v_rider_id
       AND o.rider_started_at IS NOT NULL;
  END IF;

  UPDATE public.orders o
     SET order_status = 'out_for_delivery',
         pickup_otp_verified_at = now(),
         rider_started_at = CASE
           WHEN o.rider_id IS NOT NULL
             THEN COALESCE(LEAST(o.rider_started_at, v_earliest_started_at, now()), now())
           ELSE o.rider_started_at
         END,
         manual_dispatch = true,
         manual_dispatch_note = 'Owner dispatch: visual pickup code confirmed'
   WHERE o.id = p_order_id
     AND o.order_status = 'ready'
     AND o.pickup_otp_verified_at IS NULL;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_order_id, false, 'invalid_state'::text;
    RETURN;
  END IF;

  UPDATE public.order_pickup_codes c
     SET closed_at = now(),
         closed_reason = 'dispatched',
         closed_by = p_dispatched_by
   WHERE c.order_id = p_order_id
     AND c.closed_at IS NULL;

  RETURN QUERY SELECT p_order_id, true, 'dispatched'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.dispatch_order_pickup(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_order_pickup(UUID, TEXT)
  TO service_role;
