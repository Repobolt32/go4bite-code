-- Spec #226 / Ticket #229: switch-aware rider active-order cap.
--
-- Replaces enforce_rider_active_cap so new rider assignments are capped at:
--   * two active orders when Automatic batching is enabled (default), or
--   * one active order when it is disabled.
--
-- The check runs only on assignment transitions: an INSERT that carries a
-- rider_id, or an UPDATE that changes rider_id to a non-null value. Updates
-- that leave rider_id unchanged (all status transitions, grandfathered batched
-- pairs, cancellation/delivery) skip the check entirely.
--
-- Lock order (same as acceptance): per-rider advisory transaction lock first,
-- then the 'global' app_settings row FOR SHARE. A switch-off save either commits
-- before this read (assignment sees it off and is capped at one) or waits for
-- this transaction (the assignment stands). Missing settings row or null flag
-- is treated as enabled; schema-qualified public.app_settings, id = 'global'.
--
-- Accepted residuals (documented per Ticket #229 / ADR 0005):
--   1. A non-assignment update that reactivated a terminal order would bypass
--      the cap; no current application code path does this.
--   2. Superseded join_batch_held_pair's second update is not an assignment
--      transition, but it cannot create a new pair because the rider must
--      already hold exactly two active orders. Superseded join_batch assigns
--      order B by changing rider_id from null, so the assignment check covers
--      it where that RPC still exists. New second-order acceptance goes through
--      accept_second_order_batch_v2_core, whose candidate assignment update is
--      also an assignment transition (and the RPC refuses earlier when off).

CREATE OR REPLACE FUNCTION public.enforce_rider_active_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_other_active integer;
  v_batching_enabled boolean;
  v_active_limit integer;
BEGIN
  IF NEW.rider_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.order_status IN ('delivered', 'cancelled') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.rider_id IS NOT DISTINCT FROM NEW.rider_id THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Serialize concurrent assignments for the same rider before reading the
  -- switch, then hold the global settings row share lock in the same order as
  -- second-order acceptance.
  PERFORM pg_advisory_xact_lock(hashtext(NEW.rider_id::text));

  SELECT COALESCE(a.batching_enabled, true)
    INTO v_batching_enabled
    FROM public.app_settings a
   WHERE a.id = 'global'
   FOR SHARE;

  IF NOT FOUND THEN
    v_batching_enabled := true;
  END IF;

  v_active_limit := CASE WHEN v_batching_enabled THEN 2 ELSE 1 END;

  SELECT COUNT(*) INTO v_other_active
  FROM public.orders
  WHERE rider_id = NEW.rider_id
    AND id <> NEW.id
    AND order_status NOT IN ('delivered', 'cancelled');

  IF v_other_active >= v_active_limit THEN
    IF v_batching_enabled THEN
      RAISE EXCEPTION 'Rider % already has 2 active orders', NEW.rider_id;
    ELSE
      RAISE EXCEPTION 'Rider % already has 1 active order (automatic batching is off)', NEW.rider_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_rider_active_cap ON public.orders;
CREATE TRIGGER trg_enforce_rider_active_cap
  BEFORE INSERT OR UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.enforce_rider_active_cap();
