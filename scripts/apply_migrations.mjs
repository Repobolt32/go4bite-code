import pg from 'pg';
import * as dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Destructive contract migrations are never applied by a default run. They
// require explicit opt-in after additive migrations, full app deploy, a clean
// live dependency re-check, backup, and explicit user approval. See
// docs/plans/2026-12-28-spec-208-batch-rpc-contract-RUNBOOK.md.
export const DESTRUCTIVE_MIGRATIONS = new Set([
  'supabase/migrations/20261228000006_retire_superseded_batch_rpcs.sql',
]);

export function planMigrations(files, recordedVersions, { allowDestructive = false } = {}) {
  return files.map((relPath) => {
    const fileName = path.basename(relPath);
    const version = fileName.split('_')[0];
    if (recordedVersions.has(version)) {
      return { relPath, version, action: 'skip-recorded' };
    }
    if (DESTRUCTIVE_MIGRATIONS.has(relPath) && !allowDestructive) {
      return { relPath, version, action: 'skip-destructive' };
    }
    return { relPath, version, action: 'run' };
  });
}

const files = [
  'supabase/migrations/20260914000000_batch_rpc_guards.sql',
  'supabase/migrations/20260915000000_rider_token_version.sql',
  'supabase/migrations/20260916000000_rider_active_cap.sql',
  'supabase/migrations/20260917000000_wave_g_search_path_pins.sql',
  'supabase/migrations/20260917010000_wave_g_db_integrity.sql',
  'supabase/migrations/20260917020000_wave_g_retention.sql',
  'supabase/migrations/20260917030000_wave_g_payment_offer_unique.sql',
  'supabase/migrations/20260917040000_wave_g_distance_check.sql',
  'supabase/migrations/20260917050000_hunt_integrity_and_concurrency.sql',
  'supabase/migrations/20260918000000_batches_rls.sql',
  'supabase/migrations/20260918000001_license_table.sql',
  'supabase/migrations/20260918000002_fix_role_grants.sql',
  'supabase/migrations/20260918000003_fix_function_grants.sql',
  'supabase/migrations/20260919000000_fix_app_settings_id_cast.sql',
  'supabase/migrations/20260919000001_orders_tracking_security_invoker.sql',
  'supabase/migrations/20260919000003_drop_placed_order_status.sql',
  'supabase/migrations/20260919000004_revoke_anon_broad_grants.sql',
  'supabase/migrations/20260919000005_auto_cancel_stale_orders.sql',
  'supabase/migrations/20260919000006_clear_delivered_at_on_cancel.sql',
  'supabase/migrations/20260919000007_revoke_purge_rpc.sql',
  'supabase/migrations/20260919000008_create_order_total_guard.sql',
  'supabase/migrations/20260919000009_settle_rider_week.sql',
  'supabase/migrations/20260919000010_reject_offline_batch_assign.sql',
  'supabase/migrations/20260920000000_fix_batch_fk_ordering.sql',
  'supabase/migrations/20260920000001_customer_upsert_trigger.sql',
  'supabase/migrations/20260920000002_idempotency_hours_min_order_settlement.sql',
  'supabase/migrations/20260920000003_simplified_batch_rule.sql',
  'supabase/migrations/20260920000004_rider_offer_rejections.sql',
  'supabase/migrations/20260921000000_rapido_booking_flag.sql',
  'supabase/migrations/20260921000001_complete_stuck_orders.sql',
  'supabase/migrations/20260922000000_schedule_complete_stuck_orders.sql',
  'supabase/migrations/20260922000001_rapido_hardening.sql',
  'supabase/migrations/20260922000002_fix_batch_rpc_order.sql',
  'supabase/migrations/20260923000000_batch_delay_gate.sql',
  'supabase/migrations/20260923000001_drop_stale_join_batch_overloads.sql',
  'supabase/migrations/20260926000000_lock_client_privileges.sql',
  'supabase/migrations/20260929000000_rapido_sweep_scoping.sql',
  'supabase/migrations/20260930000000_orders_restaurant_id.sql',
  'supabase/migrations/20261002000000_unify_delivery_toggle.sql',
  'supabase/migrations/20261002010000_restaurant_id_unique_arbiter.sql',
  'supabase/migrations/20261004000000_owner_credentials.sql',
  'supabase/migrations/20261004010000_restaurant_payment_settings.sql',
  'supabase/migrations/20261004020000_restaurant_profile.sql',
  'supabase/migrations/20261009000000_restaurant_profile_tax_enabled.sql',
  'supabase/migrations/20261012000000_rider_locations_rider_created_index.sql',
  'supabase/migrations/20261012010000_add_rider_location_updated_at.sql',
  'supabase/migrations/20261012020000_rider_location_updated_at_db_clock.sql',
  'supabase/migrations/20261014000000_push_subscriptions.sql',
  'supabase/migrations/20261015000000_cod_revenue_on_deliver.sql',
  'supabase/migrations/20261015120000_tracking_pipeline.sql',
  'supabase/migrations/20261017000000_restaurant_profile_billing_settings.sql',
  'supabase/migrations/20261018000000_lifecycle_pickup_otp.sql',
  'supabase/migrations/20261018000100_lifecycle_cancellation.sql',
  'supabase/migrations/20261018000200_lifecycle_order_returns.sql',
  'supabase/migrations/20261018000300_create_dish_ratings.sql',
  'supabase/migrations/20261018000400_add_rating_threshold.sql',
  'supabase/migrations/20261019000000_harden_dish_ratings.sql',
  'supabase/migrations/20261020000000_webhook_event_ledger.sql',
  'supabase/migrations/20261021000000_delivery_proof.sql',
  'supabase/migrations/20261022000000_pickup_otp_hashing.sql',
  'supabase/migrations/20261023000000_lock_rider_locations_anon.sql',
  'supabase/migrations/20261023000001_default_privileges_deny.sql',
  'supabase/migrations/20261023000002_admin_session_epoch.sql',
  'supabase/migrations/20261023000003_cron_heartbeats.sql',
  'supabase/migrations/20261026000000_order_refunded_amount.sql',
  'supabase/migrations/20261026100000_return_handback_otp.sql',
  'supabase/migrations/20261026200000_return_penalty_evidence.sql',
  'supabase/migrations/20261027000000_orders_tax_amount.sql',
  'supabase/migrations/20261028000000_delivery_proof_backfill.sql',
  'supabase/migrations/20261030000000_rider_payout_slabs.sql',
  'supabase/migrations/20261030000001_deliver_order_credits_earning.sql',
  'supabase/migrations/20261031000000_delivery_fee_settings.sql',
  'supabase/migrations/20261031000001_owner_delivery_override.sql',
  'supabase/migrations/20261101000001_webhook_event_status_lifecycle.sql',
  'supabase/migrations/20261101000002_order_pickup_codes.sql',
  'supabase/migrations/20261106000000_rider_entered_pickup_otp.sql',
  'supabase/migrations/20261111000000_restaurant_settings_cancellation_fee.sql',
  'supabase/migrations/20261111000100_auto_cancel_refund_amount.sql',
  'supabase/migrations/20261112000000_rapido_cod_settlement.sql',
  'supabase/migrations/20261112000100_drop_awaiting_pickup_otp_status.sql',
  'supabase/migrations/20261122000000_raise_auto_reject_default.sql',
  'supabase/migrations/20261122000001_webhook_event_processed_note.sql',
  'supabase/migrations/20261122000002_create_order_items_snapshot_guard.sql',
  'supabase/migrations/20261127000001_delivery_handover_proof.sql',
  'supabase/migrations/20261127000002_auth_hardening.sql',
  'supabase/migrations/20261127000003_whatsapp_outbox.sql',
  'supabase/migrations/20261130000000_dissolve_batch.sql',
  'supabase/migrations/20261202000000_recovery_otps.sql',
  'supabase/migrations/20261206000000_penalty_carry_forward.sql',
  'supabase/migrations/20261206000001_order_friendly_id.sql',
  'supabase/migrations/20261206000002_orders_paid_at.sql',
  'supabase/migrations/20261209000000_unified_delivery_charge.sql',
  'supabase/migrations/20261209000002_visiting_card_address.sql',
  'supabase/migrations/20261213000000_revoke_anon_auth_tables.sql',
  'supabase/migrations/20261220000000_gst_invoice_serial.sql',
  'supabase/migrations/20261222000000_rider_return_pay.sql',
  'supabase/migrations/20261222000001_batch_return_pay.sql',
  'supabase/migrations/20261222000002_rider_peak_pay.sql',
  'supabase/migrations/20261222000003_settlement_breakdown_snapshots.sql',
  'supabase/migrations/20261224000000_split_delivery_charge_rider_payout.sql',
  'supabase/migrations/20261228000000_per_parcel_pickup_dispatch.sql',
  'supabase/migrations/20261228000001_automatic_batch_acceptance.sql',
  'supabase/migrations/20261228000002_pickup_issue_recovery.sql',
  'supabase/migrations/20261228000003_post_pickup_separation.sql',
  'supabase/migrations/20261228000004_batch_safe_cancellation.sql',
  'supabase/migrations/20261228120000_automatic_batch_acceptance_hardening.sql',
  'supabase/migrations/20261228000005_legacy_invalid_batch_normalization.sql',
  'supabase/migrations/20261228130000_survivor_metrics_hardening.sql',
  'supabase/migrations/20261229000000_review_214_215_hardening.sql',
  'supabase/migrations/20261230000000_rider_settlement_ledger.sql',
  'supabase/migrations/20261230000001_rider_settlement_cutover.sql',
  'supabase/migrations/20261231000000_automatic_batching_switch.sql',
  'supabase/migrations/20261231000001_batching_switch_acceptance.sql',
  'supabase/migrations/20261231000002_batching_switch_cap.sql',
  'supabase/migrations/20261231020000_customer_unavailable.sql',
  'supabase/migrations/20261231020100_customer_unavailable_evidence.sql',
  'supabase/migrations/20261231020200_delivery_db_location.sql',
  'supabase/migrations/20261231020300_customer_unavailable_fixes.sql',
  'supabase/migrations/20261231020400_customer_unavailable_call_attempt_fix.sql',
  'supabase/migrations/20261231030000_debt_adjustments.sql',
  'supabase/migrations/20261231030100_debt_adjustment_limits.sql',
  'supabase/migrations/20261231040000_restaurant_batch_holds.sql',
  'supabase/migrations/20261231040100_restaurant_batch_holds_fixes.sql',
  'supabase/migrations/20261231040200_restaurant_batch_holds_trigger_fix.sql',
  // Destructive contract migration (Spec #208 ticket #216), always listed
  // last. Requires APPLY_DESTRUCTIVE_MIGRATIONS=1 in addition to the runbook
  // approval gates; skipped with a warning otherwise.
  'supabase/migrations/20261228000006_retire_superseded_batch_rpcs.sql',
];

async function main() {
  dotenv.config();

  const rawUrl = process.env.SUPABASE_DB_URL;
  if (!rawUrl) {
    console.error('SUPABASE_DB_URL is missing in .env');
    process.exit(1);
  }

  // 6543 pooler workaround per supabase/CONNECTION-ISSUE.md: 5432 TLS often hangs
  const dbUrl = rawUrl.includes(':5432') ? rawUrl.replace(':5432', ':6543') : rawUrl;
  if (dbUrl !== rawUrl) console.log('Note: rewrote SUPABASE_DB_URL port 5432 -> 6543 for pooler TLS workaround');

  const client = new pg.Client({
    connectionString: dbUrl,
    ssl: { rejectUnauthorized: false }
  });

  await client.connect();
  console.log('Connected to PostgreSQL');

  // Keep the same migration ledger shape the Supabase CLI uses, so
  // `supabase migration list` / `db push` stay in sync.
  await client.query('CREATE SCHEMA IF NOT EXISTS supabase_migrations');
  await client.query(`
    CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (
      version TEXT NOT NULL PRIMARY KEY,
      name TEXT,
      statements TEXT[]
    )
  `);
  const recordedResult = await client.query('SELECT version FROM supabase_migrations.schema_migrations');
  const recorded = new Set(recordedResult.rows.map((row) => row.version));
  console.log(`${recorded.size} migration(s) already recorded; unrecorded files will run.`);

  // CREATE OR REPLACE cannot change a return type, so 20260919000009 needs the
  // old signature dropped first. Only do that on the run that executes it —
  // otherwise a re-run would drop the live function and then skip its migration.
  if (!recorded.has('20260919000009')) {
    await client.query(`DROP FUNCTION IF EXISTS public.settle_rider_week(uuid,date,date,integer,numeric,numeric,numeric,text);`);
  }

  const allowDestructive = process.env.APPLY_DESTRUCTIVE_MIGRATIONS === '1';
  const plan = planMigrations(files, recorded, { allowDestructive });
  const skippedDestructive = [];

  for (const entry of plan) {
    const { relPath, version, action } = entry;

    if (action === 'skip-recorded') {
      console.log(`Skipping ${relPath} (already recorded)`);
      continue;
    }
    if (action === 'skip-destructive') {
      skippedDestructive.push(relPath);
      console.warn(
        `SKIPPED destructive migration ${relPath} (pending). ` +
          'Set APPLY_DESTRUCTIVE_MIGRATIONS=1 only after backup and explicit approval.'
      );
      continue;
    }

    const fileName = path.basename(relPath);
    const name = fileName.replace(/^\d+_/, '').replace(/\.sql$/, '');
    const fullPath = path.resolve(process.cwd(), relPath);
    console.log(`Executing ${relPath}...`);
    const sql = fs.readFileSync(fullPath, 'utf8');

    // Schema change + ledger row commit together: a failed run can never
    // leave applied-but-unrecorded history behind again.
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query(
        `INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
         VALUES ($1, $2, $3)
         ON CONFLICT (version) DO NOTHING`,
        [version, name, [sql]]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
    recorded.add(version);
    console.log(`Successfully executed and recorded ${relPath}`);
  }

  if (skippedDestructive.length > 0) {
    console.warn(
      `Destructive migration(s) not applied: ${skippedDestructive.join(', ')}. ` +
        'All additive migrations completed.'
    );
  }

  // Gap 3 cleanup: drop old 11-arg batch overloads if they linger (pre-simplified rule)
  await client.query(`DROP FUNCTION IF EXISTS public.join_batch(uuid,uuid,uuid,uuid,text,jsonb,numeric,numeric,numeric,numeric,text)`);
  await client.query(`DROP FUNCTION IF EXISTS public.join_batch_held_pair(uuid,uuid,uuid,uuid,text,jsonb,numeric,numeric,numeric,numeric,text)`);
  console.log('Old batch overloads dropped (if existed).');

  // Per-clone data belongs in docs/clone-config.sql; never bake coordinates
  // into the runner. Only seed when the clone's env supplies them.
  const restoLat = process.env.NEXT_PUBLIC_RESTO_LAT;
  const restoLng = process.env.NEXT_PUBLIC_RESTO_LNG;
  if (restoLat && restoLng) {
    await client.query(
      `INSERT INTO public.app_settings (id, resto_lat, resto_lng)
       VALUES ('global', $1, $2)
       ON CONFLICT (id) DO UPDATE
         SET resto_lat = COALESCE(public.app_settings.resto_lat, EXCLUDED.resto_lat),
             resto_lng = COALESCE(public.app_settings.resto_lng, EXCLUDED.resto_lng)`,
      [Number(restoLat), Number(restoLng)]
    );
    console.log('app_settings coordinate row confirmed from NEXT_PUBLIC_RESTO_LAT/LNG.');
  } else {
    console.log('Skipping app_settings coordinate seed (NEXT_PUBLIC_RESTO_LAT/LNG unset).');
  }

  await client.end();
  console.log('Done!');
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch(err => {
    console.error('Migration error:', err);
    process.exit(1);
  });
}
