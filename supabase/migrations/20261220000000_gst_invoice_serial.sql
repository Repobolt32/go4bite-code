 -- Per-financial-year GST invoice serial, allocated once at first TAX INVOICE print.
--
-- Format: INV/<YY-YY>/<NNNN> (e.g. INV/26-27/0001), <= 16 chars through 99,999
-- invoices per financial year. Financial year runs April 1 to March 31 in
-- Asia/Kolkata. Concurrency-safe via row lock on orders + atomic upsert on
-- invoice_fy_counters.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS invoice_number TEXT,
  ADD COLUMN IF NOT EXISTS invoice_fy TEXT,
  ADD COLUMN IF NOT EXISTS invoice_issued_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_invoice_fy_number
  ON public.orders (invoice_fy, invoice_number)
  WHERE invoice_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.invoice_fy_counters (
  invoice_fy  TEXT NOT NULL,
  last_serial INTEGER NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invoice_fy_counters_pkey PRIMARY KEY (invoice_fy)
);

ALTER TABLE public.invoice_fy_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.invoice_fy_counters FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.invoice_fy_counters TO service_role;

CREATE OR REPLACE FUNCTION public.allocate_order_invoice_number(p_order_id uuid)
RETURNS TABLE(invoice_number text, invoice_fy text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing_no TEXT;
  v_existing_fy TEXT;
  v_status TEXT;
  v_ist_date DATE;
  v_month INTEGER;
  v_fy_start_yr INTEGER;
  v_fy TEXT;
  v_serial INTEGER;
  v_inv_no TEXT;
BEGIN
  SELECT o.invoice_number, o.invoice_fy, o.order_status
  INTO v_existing_no, v_existing_fy, v_status
  FROM public.orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order % not found', p_order_id;
  END IF;

  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot allocate invoice for cancelled order %', p_order_id;
  END IF;

  IF v_existing_no IS NOT NULL THEN
    RETURN QUERY SELECT v_existing_no, v_existing_fy;
    RETURN;
  END IF;

  v_ist_date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_month := EXTRACT(MONTH FROM v_ist_date)::integer;
  v_fy_start_yr := CASE
    WHEN v_month >= 4 THEN EXTRACT(YEAR FROM v_ist_date)::integer
    ELSE EXTRACT(YEAR FROM v_ist_date)::integer - 1
  END;

  v_fy := lpad((v_fy_start_yr % 100)::text, 2, '0')
    || '-' || lpad(((v_fy_start_yr + 1) % 100)::text, 2, '0');

  INSERT INTO public.invoice_fy_counters (invoice_fy, last_serial, updated_at)
  VALUES (v_fy, 1, now())
  ON CONFLICT ON CONSTRAINT invoice_fy_counters_pkey DO UPDATE
    SET last_serial = public.invoice_fy_counters.last_serial + 1,
        updated_at = now()
  RETURNING last_serial INTO v_serial;

  v_inv_no := 'INV/' || v_fy || '/' ||
    CASE WHEN v_serial < 10000
         THEN lpad(v_serial::text, 4, '0')
         ELSE v_serial::text
    END;

  UPDATE public.orders
  SET invoice_number = v_inv_no,
      invoice_fy = v_fy,
      invoice_issued_at = now()
  WHERE id = p_order_id;

  RETURN QUERY SELECT v_inv_no, v_fy;
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_order_invoice_number(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_order_invoice_number(uuid) TO service_role;
