-- Spec #225B: private evidence storage, case-scoped attach and retention purge.
-- Additive, restaurant-neutral. Evidence lives in a private bucket (no public
-- read policy); access is only through short-lived server-generated signed URLs
-- for the authenticated owner or the case's rider.

INSERT INTO storage.buckets (id, name, public)
VALUES ('customer-unavailable-evidence', 'customer-unavailable-evidence', false)
ON CONFLICT (id) DO UPDATE SET public = false;

-- Attach evidence metadata after the configured wait has elapsed. The object
-- path must be keyed by this order + case; validation of bytes/size happens in
-- the upload server action before the object is written.
CREATE OR REPLACE FUNCTION public.attach_customer_unavailable_evidence(
  p_order_id UUID,
  p_rider_id UUID,
  p_object_path TEXT,
  p_content_type TEXT,
  p_size INTEGER
) RETURNS TABLE (
  result TEXT,
  reason TEXT,
  case_id UUID,
  evidence_object_path TEXT,
  evidence_content_type TEXT,
  evidence_size INTEGER,
  evidence_uploaded_at TIMESTAMPTZ,
  wait_expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_case public.customer_unavailable_cases%ROWTYPE;
  v_prefix TEXT;
BEGIN
  SELECT * INTO v_order
    FROM public.orders o
   WHERE o.id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_found'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_order.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_order.order_status IS DISTINCT FROM 'out_for_delivery' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'order_not_active'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT * INTO v_case
    FROM public.customer_unavailable_cases c
   WHERE c.order_id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'no_case'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_case.rider_id IS DISTINCT FROM p_rider_id THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'not_assigned'::TEXT, v_case.id, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, v_case.wait_expires_at;
    RETURN;
  END IF;

  IF v_case.status IS DISTINCT FROM 'active' THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'case_not_active'::TEXT, v_case.id, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, v_case.wait_expires_at;
    RETURN;
  END IF;

  IF now() < v_case.wait_expires_at THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'wait_not_elapsed'::TEXT, v_case.id, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, v_case.wait_expires_at;
    RETURN;
  END IF;

  IF p_content_type IS NULL
     OR p_content_type NOT IN ('image/jpeg', 'image/png', 'image/webp', 'image/avif') THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'invalid_type'::TEXT, v_case.id, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, v_case.wait_expires_at;
    RETURN;
  END IF;

  IF p_size IS NULL OR p_size <= 0 OR p_size > 10485760 THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'invalid_size'::TEXT, v_case.id, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, v_case.wait_expires_at;
    RETURN;
  END IF;

  v_prefix := 'customer-unavailable/' || p_order_id::TEXT || '/' || v_case.id::TEXT || '/';
  IF p_object_path IS NULL
     OR left(p_object_path, length(v_prefix)) IS DISTINCT FROM v_prefix
     OR position('..' IN p_object_path) > 0 THEN
    RETURN QUERY SELECT 'refused'::TEXT, 'invalid_path'::TEXT, v_case.id, NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::TIMESTAMPTZ, v_case.wait_expires_at;
    RETURN;
  END IF;

  UPDATE public.customer_unavailable_cases
     SET evidence_object_path = p_object_path,
         evidence_content_type = p_content_type,
         evidence_size = p_size,
         evidence_uploaded_at = now(),
         evidence_uploaded_by = p_rider_id,
         evidence_purged_at = NULL,
         updated_at = now()
   WHERE id = v_case.id
   RETURNING * INTO v_case;

  RETURN QUERY SELECT
    'attached'::TEXT,
    NULL::TEXT,
    v_case.id,
    v_case.evidence_object_path,
    v_case.evidence_content_type,
    v_case.evidence_size,
    v_case.evidence_uploaded_at,
    v_case.wait_expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.attach_customer_unavailable_evidence(UUID, UUID, TEXT, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_customer_unavailable_evidence(UUID, UUID, TEXT, TEXT, INTEGER)
  TO service_role;

-- DB-clock eligibility for evidence purge: resolved, not disputed open, and at
-- least 7 days since resolution or since the dispute was closed.
CREATE OR REPLACE FUNCTION public.list_expired_customer_unavailable_evidence(
  p_limit INTEGER DEFAULT 50
) RETURNS TABLE (
  case_id UUID,
  order_id UUID,
  evidence_object_path TEXT,
  resolved_at TIMESTAMPTZ,
  dispute_closed_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT c.id,
         c.order_id,
         c.evidence_object_path,
         c.resolved_at,
         c.dispute_closed_at
    FROM public.customer_unavailable_cases c
   WHERE c.evidence_object_path IS NOT NULL
     AND c.evidence_purged_at IS NULL
     AND c.status IN ('declared', 'resolved')
     AND c.resolved_at IS NOT NULL
     AND c.dispute_status <> 'open'
     AND now() >= COALESCE(c.dispute_closed_at, c.resolved_at) + INTERVAL '7 days'
   ORDER BY c.resolved_at ASC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
$$;

REVOKE ALL ON FUNCTION public.list_expired_customer_unavailable_evidence(INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_expired_customer_unavailable_evidence(INTEGER)
  TO service_role;

-- Clear the evidence reference only when the case is still eligible (a dispute
-- opened after listing wins) and the object path still matches.
CREATE OR REPLACE FUNCTION public.mark_customer_unavailable_evidence_purged(
  p_case_id UUID,
  p_expected_path TEXT
) RETURNS TABLE (purged BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE public.customer_unavailable_cases c
     SET evidence_object_path = NULL,
         evidence_purged_at = now(),
         updated_at = now()
   WHERE c.id = p_case_id
     AND c.evidence_object_path = p_expected_path
     AND c.evidence_purged_at IS NULL
     AND c.status IN ('declared', 'resolved')
     AND c.resolved_at IS NOT NULL
     AND c.dispute_status <> 'open'
     AND now() >= COALESCE(c.dispute_closed_at, c.resolved_at) + INTERVAL '7 days';

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN QUERY SELECT (v_updated > 0);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_customer_unavailable_evidence_purged(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_customer_unavailable_evidence_purged(UUID, TEXT)
  TO service_role;
