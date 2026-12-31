-- Spec #226 / Ticket #227: owner-controlled Automatic batching switch.
-- Additive and restaurant-neutral. The flag lives on the existing 'global'
-- app_settings row only (the separate '1' row holds restaurant coordinates).
-- Existing rows and fresh clones inherit true, preserving Spec #208 behaviour.
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS batching_enabled BOOLEAN NOT NULL DEFAULT true;
