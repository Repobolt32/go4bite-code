-- Fix: the order-touch expiry trigger ran BEFORE UPDATE and resolved expired
-- holds with nested UPDATEs on the same order row, which PostgreSQL rejects
-- with "tuple to be updated was already modified by an operation triggered by
-- the current command". Move it to AFTER UPDATE so the resolver's restore
-- writes are separate commands, and resolve expired holds explicitly at the
-- top of the status-change trigger so expiry still wins over cancel/ready.

CREATE OR REPLACE FUNCTION public.batch_hold_on_order_status_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec RECORD;
BEGIN
  -- Expiry takes precedence when the hold window already elapsed.
  PERFORM public.resolve_expired_batch_holds_for_order(NEW.id);

  IF NEW.order_status = 'cancelled' AND OLD.order_status IS DISTINCT FROM 'cancelled' THEN
    FOR v_rec IN
      SELECT h.id
        FROM public.batch_holds h
       WHERE h.outcome IS NULL
         AND (h.active_order_id = NEW.id OR h.candidate_order_id = NEW.id)
       ORDER BY h.expires_at
    LOOP
      PERFORM public.resolve_batch_hold_cancelled_internal(v_rec.id, NEW.id);
    END LOOP;
  ELSIF NEW.order_status = 'ready' AND OLD.order_status IS DISTINCT FROM 'ready' THEN
    FOR v_rec IN
      SELECT h.id
        FROM public.batch_holds h
       WHERE h.outcome IS NULL
         AND (h.active_order_id = NEW.id OR h.candidate_order_id = NEW.id)
       ORDER BY h.expires_at
    LOOP
      PERFORM public.resolve_batch_hold_success_if_ready(v_rec.id);
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_batch_hold_on_order_status_change ON public.orders;
CREATE TRIGGER trg_batch_hold_on_order_status_change
  AFTER UPDATE OF order_status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.batch_hold_on_order_status_change();

CREATE OR REPLACE FUNCTION public.batch_hold_expire_on_order_touch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  PERFORM public.resolve_expired_batch_holds_for_order(NEW.id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_batch_hold_expire_on_order_touch ON public.orders;
CREATE TRIGGER trg_batch_hold_expire_on_order_touch
  AFTER UPDATE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.batch_hold_expire_on_order_touch();
