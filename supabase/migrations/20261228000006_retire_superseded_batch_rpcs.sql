-- Spec #208 ticket #216 — DESTRUCTIVE CONTRACT MIGRATION.
--
-- This migration retires the superseded manual-batching RPC surface and the
-- obsolete unversioned v1 functions that were superseded inside Spec #208.
-- It is intentionally NOT applied automatically by the ticket implementation:
-- do not apply until ALL of the following are true for the target environment
-- (see docs/plans/2026-12-28-spec-208-batch-rpc-contract-RUNBOOK.md):
--   1. Additive migrations 20261228000000..20261228130000 are applied.
--   2. All application instances run the new per-parcel/automatic-batching code.
--   3. Live dependency re-check shows no remaining routine/trigger/view/grant
--      or application/build references to the functions dropped below.
--   4. A backup/snapshot exists and the operator has explicit user approval.
--
-- Dropped (superseded legacy manual/batch-wide RPCs):
--   public.join_batch              -> automatic accept_second_order_batch_v2/v3
--   public.join_batch_held_pair    -> automatic accept_second_order_batch_v2/v3
--   public.verify_pickup_code      -> per-parcel verify_order_pickup_code(_v2)
--   public.dispatch_pickup_order   -> per-parcel dispatch_order_pickup(_v2)
--   public.dissolve_batch          -> report_pickup_issue_v2 /
--                                     cancel_order_batch_cleanup_v2
--
-- Dropped (obsolete v1 versions with no callers; current app/tests use the
-- versioned v2/v3 contracts retained below):
--   public.accept_second_order_batch
--   public.report_pickup_issue
--   public.cancel_order_batch_cleanup
--
-- Retained current contracts (deliberately NOT dropped):
--   accept_second_order_batch_v2, accept_second_order_batch_v2_core,
--   accept_second_order_batch_v3, verify_order_pickup_code,
--   verify_order_pickup_code_v2, dispatch_order_pickup,
--   dispatch_order_pickup_v2, report_pickup_issue_v2,
--   cancel_order_batch_cleanup_v2, normalize_invalid_prepickup_batch,
--   reject_offline_batch_assign.

-- Legacy manual owner-batching / batch-wide dispatch / batch-wide pickup /
-- pre-pickup-only dissolve RPCs.
DROP FUNCTION IF EXISTS public.join_batch(
  uuid, uuid, uuid, uuid, text, jsonb, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, text, numeric, numeric, numeric, numeric
);
DROP FUNCTION IF EXISTS public.join_batch_held_pair(
  uuid, uuid, uuid, uuid, text, jsonb, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, text, numeric, numeric, numeric, numeric
);
DROP FUNCTION IF EXISTS public.verify_pickup_code(uuid, uuid);
DROP FUNCTION IF EXISTS public.dispatch_pickup_order(uuid[], text);
DROP FUNCTION IF EXISTS public.dissolve_batch(
  uuid, numeric, integer, integer, numeric, numeric
);

-- Obsolete unversioned v1 functions superseded within Spec #208.
DROP FUNCTION IF EXISTS public.accept_second_order_batch(
  uuid, uuid, uuid, uuid, uuid, timestamp with time zone,
  timestamp with time zone, numeric, numeric, numeric, numeric, numeric
);
DROP FUNCTION IF EXISTS public.report_pickup_issue(
  uuid, uuid, numeric, numeric, numeric, integer, integer
);
DROP FUNCTION IF EXISTS public.cancel_order_batch_cleanup(
  uuid, numeric, numeric, numeric, integer, integer
);
