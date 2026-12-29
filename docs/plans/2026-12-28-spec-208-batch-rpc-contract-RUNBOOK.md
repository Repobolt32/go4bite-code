# Spec #208 — Batch RPC expand/contract deployment runbook

Date: 2026-12-28
Ticket: #216 (retire superseded batch RPCs)
Contract migration: `supabase/migrations/20261228000006_retire_superseded_batch_rpcs.sql`
Status: migration prepared and verified in a rolled-back transaction only;
**NOT applied** to the hosted test or production database.

## Scope

Spec #208 is an **expand/contract** change, not purely additive. The additive
migrations keep the old manual-batching RPCs callable while the new application
rolls out. A separate destructive contract migration then removes the old RPCs
only after all instances run the new code and live dependencies are re-checked.

Do **not** apply `20261228000006_retire_superseded_batch_rpcs.sql` automatically
or as part of deploying the application. It requires a backup and explicit user
confirmation for the target environment.

## Step 1 — Apply additive migrations

Apply all Spec #208 additive migrations for the target environment (in order;
they are already recorded on the hosted test DB as of 2026-12-28):

1. `20261228000000_per_parcel_pickup_dispatch.sql`
2. `20261228000001_automatic_batch_acceptance.sql`
3. `20261228000002_pickup_issue_recovery.sql`
4. `20261228000003_post_pickup_separation.sql`
5. `20261228000004_batch_safe_cancellation.sql`
6. `20261228000005_legacy_invalid_batch_normalization.sql`
7. `20261228120000_automatic_batch_acceptance_hardening.sql`
8. `20261228130000_survivor_metrics_hardening.sql`

Confirm the legacy functions still exist during this window (the new app and
old app compatibility both depend on keeping them callable until Step 5):

- `public.join_batch`
- `public.join_batch_held_pair`
- `public.verify_pickup_code`
- `public.dispatch_pickup_order`
- `public.dissolve_batch`
- obsolete unversioned v1 functions to be retired in the contract:
  `public.accept_second_order_batch`, `public.report_pickup_issue`,
  `public.cancel_order_batch_cleanup`

`scripts/apply_migrations.mjs` lists the additive files and the contract file
after `20261228130000`; do not run that runner against a target until its
destructive entry is approved.

## Step 2 — Deploy all new application instances

1. Deploy the new application build from the Spec #208 integration branch.
2. Confirm every running instance serves the new build (for example via
   `/api/version` matching `NEXT_PUBLIC_APP_BUILD_ID`); drain or replace old
   instances so no pre-#208 instance can still call legacy RPCs.
3. Confirm owner manual batching surfaces and routes are absent: no Combine /
   Batch-onto / merge-recommendation / lost-batch alert controls, and no
   `combineAndDispatch` / `combineHeldPair` owner actions or recommendation API
   callers.
4. Confirm the rider/owner flows use the per-parcel and automatic contracts:
   - automatic second-order acceptance: `accept_second_order_batch_v2` / `_v3`
   - per-parcel pickup: `verify_order_pickup_code` / `verify_order_pickup_code_v2`
   - per-parcel dispatch: `dispatch_order_pickup` / `dispatch_order_pickup_v2`
   - pickup issue: `report_pickup_issue_v2`
   - cancellation cleanup: `cancel_order_batch_cleanup_v2`

## Step 3 — Live dependency re-check (read-only)

Run against the target database **before** dropping anything. The expected
result is zero rows (comments in routine bodies are stripped; the legacy
functions themselves are excluded):

```sql
WITH targets(name) AS (
  VALUES
    ('join_batch'), ('join_batch_held_pair'), ('verify_pickup_code'),
    ('dispatch_pickup_order'), ('dissolve_batch'),
    ('accept_second_order_batch'), ('report_pickup_issue'),
    ('cancel_order_batch_cleanup')
),
pat AS (
  SELECT '\m(' || string_agg(name, '|') || ')\M' AS rx FROM targets
)
SELECT 'routine' AS kind,
       n.nspname || '.' || p.proname || '(' ||
         pg_get_function_identity_arguments(p.oid) || ')' AS object,
       string_agg(DISTINCT t.name, ', ') AS detail
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN targets t, pat
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND p.proname <> t.name
  AND regexp_replace(p.prosrc, '--[^\n]*|/\*.*?\*/', '', 'g') ~ ('\m' || t.name || '\M')
GROUP BY 1, 2
UNION ALL
SELECT 'trigger', n.nspname || '.' || c.relname || '.' || tg.tgname, p.proname
FROM pg_trigger tg
JOIN pg_class c ON c.oid = tg.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = tg.tgfoid
CROSS JOIN targets t
WHERE NOT tg.tgisinternal
  AND (p.proname = t.name OR pg_get_triggerdef(tg.oid) ~ ('\m' || t.name || '\M'))
UNION ALL
SELECT 'view', schemaname || '.' || viewname, 'match'
FROM pg_views, pat
WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  AND definition ~ pat.rx
UNION ALL
SELECT 'view', schemaname || '.' || matviewname, 'match'
FROM pg_matviews, pat
WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  AND definition ~ pat.rx
UNION ALL
SELECT 'policy', schemaname || '.' || tablename || '.' || policyname, 'match'
FROM pg_policies, pat
WHERE COALESCE(qual, '') ~ pat.rx OR COALESCE(with_check, '') ~ pat.rx
UNION ALL
SELECT 'constraint', n.nspname || '.' || c.relname || '.' || con.conname, 'match'
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN pat
WHERE pg_get_constraintdef(con.oid) ~ pat.rx
UNION ALL
SELECT 'default', n.nspname || '.' || c.relname || '.' || d.adnum::text, 'match'
FROM pg_attrdef d
JOIN pg_class c ON c.oid = d.adrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN pat
WHERE pg_get_expr(d.adbin, d.adrelid) ~ pat.rx
ORDER BY 1, 2;
```

Also inspect grants on any remaining target functions (pre-drop they are
expected to show only `postgres` and `service_role`; dropping the function
removes its ACL):

```sql
SELECT p.proname,
       pg_get_function_identity_arguments(p.oid) AS args,
       p.proacl::text AS acl
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'join_batch', 'join_batch_held_pair', 'verify_pickup_code',
    'dispatch_pickup_order', 'dissolve_batch',
    'accept_second_order_batch', 'report_pickup_issue',
    'cancel_order_batch_cleanup'
  )
ORDER BY p.proname;
```

And re-run the repository/build reference grep (expected to show only
historical migrations/tests or `DROP` cleanup statements, never callers):

```bash
grep -rn --exclude-dir=node_modules --exclude-dir=.git --exclude='*.sql' \
  -E '\b(join_batch|join_batch_held_pair|verify_pickup_code|dispatch_pickup_order|dissolve_batch)\b' \
  src scripts docs
```

Do not proceed if any live routine body (outside comments), trigger, view,
policy, constraint, default, grant, or application/build caller still
references a dropped function.

### Dependency-check evidence recorded 2026-12-28

Checked against the hosted test database via `SUPABASE_DB_URL` (read-only
queries; no state changed):

- All eight target functions existed with the exact live signatures listed in
  the contract migration; `pg_depend` returned no reverse dependencies.
- Routine bodies (comment-stripped), triggers (only
  `orders.trg_reject_offline_batch_assign` -> `reject_offline_batch_assign`,
  which is retained), views/matviews, rules/policies, constraints, and column
  defaults contained **zero** references to the dropped functions.
- Function ACLs for all eight targets were only `postgres` and `service_role`.
- Repository references cleaned: `src/types/database.types.ts` entries removed;
  test support helpers seed batch rows directly; integration tests adapted to
  current RPCs; active docs/comments updated. Remaining matches are historical
  migration SQL, migration-source unit tests, historical plan/research/spec
  docs, and non-calling `DROP FUNCTION IF EXISTS` lines in
  `scripts/apply_migrations.mjs`.
- Contract migration `20261228000006_retire_superseded_batch_rpcs.sql` was
  executed inside a single `BEGIN; ... ROLLBACK;` transaction on the hosted
  test DB: all eight functions were absent inside the transaction, all retained
  current functions were present, retained routine bodies (comment-stripped)
  and triggers/views/policies/constraints/defaults had zero references to the
  dropped names, and after `ROLLBACK` all eight functions were present again.
  The migration was **not** committed/applied.

## Step 4 — Backup and explicit approval

1. Take a verified backup/snapshot of the target database (or confirm the
   provider's point-in-time recovery window and record its timestamp).
2. Obtain explicit user confirmation to apply the destructive migration to the
   named target environment. Record the approval, target environment, backup
   reference, and date in the deployment record.
3. Do not apply the contract migration without both the backup and approval.

## Step 5 — Apply the destructive contract migration

Apply `supabase/migrations/20261228000006_retire_superseded_batch_rpcs.sql`
through the normal migration path (Supabase CLI/`db push` or the repo runner)
so `supabase_migrations.schema_migrations` records version `20261228000006`.
It drops exactly these functions with `DROP FUNCTION IF EXISTS` and exact live
argument types:

- `public.join_batch(uuid, uuid, uuid, uuid, text, jsonb, numeric, numeric,
  numeric, numeric, numeric, numeric, numeric, text, numeric, numeric, numeric,
  numeric)`
- `public.join_batch_held_pair(uuid, uuid, uuid, uuid, text, jsonb, numeric,
  numeric, numeric, numeric, numeric, numeric, numeric, text, numeric, numeric,
  numeric, numeric)`
- `public.verify_pickup_code(uuid, uuid)`
- `public.dispatch_pickup_order(uuid[], text)`
- `public.dissolve_batch(uuid, numeric, integer, integer, numeric, numeric)`
- `public.accept_second_order_batch(uuid, uuid, uuid, uuid, uuid, timestamp
  with time zone, timestamp with time zone, numeric, numeric, numeric, numeric,
  numeric)`
- `public.report_pickup_issue(uuid, uuid, numeric, numeric, numeric, integer,
  integer)`
- `public.cancel_order_batch_cleanup(uuid, numeric, numeric, numeric, integer,
  integer)`

Retained contracts are not dropped: `accept_second_order_batch_v2`,
`accept_second_order_batch_v2_core`, `accept_second_order_batch_v3`,
`verify_order_pickup_code`, `verify_order_pickup_code_v2`,
`dispatch_order_pickup`, `dispatch_order_pickup_v2`, `report_pickup_issue_v2`,
`cancel_order_batch_cleanup_v2`, `normalize_invalid_prepickup_batch`, and
`reject_offline_batch_assign`.

## Step 6 — Post-drop verification and smoke checks

1. Confirm all eight dropped functions are absent and the retained functions
   are present:

```sql
SELECT proname, pg_get_function_identity_arguments(oid) AS args
FROM pg_proc
WHERE pronamespace = 'public'::regnamespace
  AND proname IN (
    'join_batch', 'join_batch_held_pair', 'verify_pickup_code',
    'dispatch_pickup_order', 'dissolve_batch',
    'accept_second_order_batch', 'report_pickup_issue',
    'cancel_order_batch_cleanup',
    'accept_second_order_batch_v2', 'accept_second_order_batch_v2_core',
    'accept_second_order_batch_v3', 'verify_order_pickup_code',
    'verify_order_pickup_code_v2', 'dispatch_order_pickup',
    'dispatch_order_pickup_v2', 'report_pickup_issue_v2',
    'cancel_order_batch_cleanup_v2', 'normalize_invalid_prepickup_batch'
  )
ORDER BY proname;
```

2. Run the hosted-DB integration suites against the migrated environment:

```bash
npx vitest run --config vitest.integration.config.ts \
  src/tests/integration/orders/automatic-batch-acceptance.test.ts \
  src/tests/integration/orders/per-parcel-pickup-dispatch.test.ts \
  src/tests/integration/orders/pickup-issue-recovery.test.ts \
  src/tests/integration/orders/post-pickup-separation.test.ts \
  src/tests/integration/orders/cancellation-batch-survivor.test.ts \
  src/tests/integration/orders/survivor-metrics-hardening.test.ts \
  src/tests/integration/orders/legacy-invalid-batch-normalization.test.ts \
  src/tests/integration/orders/return-pay-batch.test.ts \
  src/tests/integration/orders/peak-pay.test.ts \
  src/tests/integration/rls/anon-lockdown.test.ts
```

3. Smoke-check the integrated runtime behavior (smoke E2E and/or focused
   journeys) for:
   - single-order delivery;
   - automatic ready-only batching (second-order offer accept/decline);
   - per-parcel rider pickup verification;
   - per-parcel owner dispatch;
   - pickup-issue separation (pre- and post-partial-pickup);
   - post-pickup return / cancellation survivor behavior.

## Rollback note

The contract migration is destructive. If a problem is found after applying it,
restore from the Step 4 backup/snapshot or re-apply the additive migrations from
this repository to recreate the dropped functions — do not attempt to edit the
contract migration after it is applied.
