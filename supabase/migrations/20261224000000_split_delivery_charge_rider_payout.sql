-- Ticket #186 (Spec #183): Split customer delivery charge from rider base payout.
-- Additive & restaurant-neutral: adds the rider base rate pair with neutral
-- defaults, backfills it from the current unified delivery values so existing
-- deployments keep identical rider payouts, and adds a check constraint.
-- Customer delivery charge remains on delivery_flat_upto_2_km /
-- delivery_per_km_above_2; legacy slab columns stay untouched and ignored.

ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS rider_base_flat_upto_2_km NUMERIC(10,2) NOT NULL DEFAULT 20,
  ADD COLUMN IF NOT EXISTS rider_base_per_km_above_2 NUMERIC(10,2) NOT NULL DEFAULT 12;

UPDATE public.app_settings
SET rider_base_flat_upto_2_km = delivery_flat_upto_2_km,
    rider_base_per_km_above_2 = delivery_per_km_above_2
WHERE delivery_flat_upto_2_km IS NOT NULL
  AND delivery_per_km_above_2 IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_app_settings_rider_base_payout'
  ) THEN
    ALTER TABLE public.app_settings
      ADD CONSTRAINT chk_app_settings_rider_base_payout CHECK (
        rider_base_flat_upto_2_km > 0
        AND rider_base_flat_upto_2_km <= 10000
        AND rider_base_per_km_above_2 > 0
        AND rider_base_per_km_above_2 <= 1000
        AND 2 * rider_base_per_km_above_2 >= rider_base_flat_upto_2_km
      );
  END IF;
END $$;

COMMENT ON COLUMN public.app_settings.delivery_flat_upto_2_km IS 'Customer delivery charge flat fee for distances <= 2 km (default 20)';
COMMENT ON COLUMN public.app_settings.delivery_per_km_above_2 IS 'Customer delivery charge per-km rate for distances > 2 km, rounded to nearest rupee (default 12)';
COMMENT ON COLUMN public.app_settings.rider_base_flat_upto_2_km IS 'Rider base pay flat rate for distances <= 2 km, independent of the customer delivery charge (default 20)';
COMMENT ON COLUMN public.app_settings.rider_base_per_km_above_2 IS 'Rider base pay per-km rate for distances > 2 km, rounded to nearest rupee, independent of the customer delivery charge (default 12)';
