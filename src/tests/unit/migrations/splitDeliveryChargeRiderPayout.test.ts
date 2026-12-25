import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs, { copyFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const MIGRATIONS_DIR = join(process.cwd(), 'supabase', 'migrations');
const SPLIT_MIGRATION = '20261224000000_split_delivery_charge_rider_payout.sql';
const CONSTRAINT_NAME = 'chk_app_settings_rider_base_payout';

type Client = import('pg').Client;

interface PgHarness {
  client: Client;
  stop: () => Promise<void>;
}

async function startPostgres(prefix: string, portBase: number): Promise<PgHarness> {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const { Client: PgClient } = await import('pg');
  const dataDir = mkdtempSync(join(os.tmpdir(), prefix));
  const port = portBase + Math.floor(Math.random() * 300);
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: 'postgres',
    password: 'postgres',
    persistent: false,
    initdbFlags: ['--encoding=UTF8'],
  });
  await pg.initialise();
  await pg.start();
  process.env.PGCLIENTENCODING = 'utf8';
  const client = new PgClient({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password: 'postgres',
    database: 'postgres',
  });
  await client.connect();
  return {
    client,
    stop: async () => {
      await client.end().catch(() => {});
      await pg.stop().catch(() => {});
      try {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // Windows PG holds temp dir locks briefly after stop
      }
    },
  };
}

const SEEDED_SETTINGS = [
  { id: 'global', flat: 35, perKm: 18 },
  { id: '1', flat: 25, perKm: 15 },
] as const;

const ORDER_ID = randomUUID();
const SETTLEMENT_ID = randomUUID();
const RIDER_ID = randomUUID();

describe('Split delivery charge / rider payout migration backfill', () => {
  let db: PgHarness;
  let preMigrationDir = '';

  beforeAll(async () => {
    db = await startPostgres('split-delivery-backfill-', 57600);

    preMigrationDir = mkdtempSync(join(os.tmpdir(), 'split-delivery-pre-'));
    const earlierFiles = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.sql') && name < SPLIT_MIGRATION)
      .sort();
    expect(earlierFiles).toContain('20261209000000_unified_delivery_charge.sql');
    for (const name of earlierFiles) {
      copyFileSync(join(MIGRATIONS_DIR, name), join(preMigrationDir, name));
    }

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { replay } = require('../../../../scripts/replay-migrations.js') as {
      replay: (args: {
        dir: string;
        client: { query: (sql: string) => Promise<unknown> };
      }) => Promise<{ applied: number; total: number }>;
    };
    const { applied, total } = await replay({ dir: preMigrationDir, client: db.client });
    expect(applied).toBe(total);
    expect(total).toBe(earlierFiles.length);

    for (const setting of SEEDED_SETTINGS) {
      await db.client.query(
        `UPDATE public.app_settings
            SET delivery_flat_upto_2_km = $1,
                delivery_per_km_above_2 = $2
          WHERE id = $3`,
        [setting.flat, setting.perKm, setting.id],
      );
    }

    await db.client.query(
      `INSERT INTO public.orders
         (id, customer_name, customer_phone, delivery_address, items,
          total_amount, delivery_fee, payment_method, payment_status, order_status,
          rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay)
       VALUES ($1, 'Backfill Customer', '9000000001', 'Backfill Address', '[]'::jsonb,
               200, 35, 'online', 'paid', 'preparing',
               47, 35, 4, 8)`,
      [ORDER_ID],
    );

    await db.client.query(
      `INSERT INTO public.riders (id, username, phone, password_hash, name)
       VALUES ($1, 'backfill-rider', '9000000002', 'hash', 'Backfill Rider')`,
      [RIDER_ID],
    );

    await db.client.query(
      `INSERT INTO public.rider_settlements
         (id, rider_id, week_start, week_end, total_deliveries,
          total_earnings, total_bonus, total_amount,
          delivered_base_pay, delivered_return_pay, delivered_peak_pay)
       VALUES ($1, $2, '2026-12-14', '2026-12-20', 3,
               128, 5, 133, 80, 20, 28)`,
      [SETTLEMENT_ID, RIDER_ID],
    );

    const splitSql = readFileSync(join(MIGRATIONS_DIR, SPLIT_MIGRATION), 'utf8');
    await db.client.query(splitSql);
  }, 300000);

  afterAll(async () => {
    await db?.stop();
    if (preMigrationDir) {
      try {
        fs.rmSync(preMigrationDir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // best-effort temp cleanup
      }
    }
  });

  it('backfills rider_base_* from the prior unified delivery values on every row', async () => {
    const { rows } = await db.client.query<{
      id: string;
      delivery_flat_upto_2_km: string;
      delivery_per_km_above_2: string;
      rider_base_flat_upto_2_km: string;
      rider_base_per_km_above_2: string;
    }>(
      `SELECT id, delivery_flat_upto_2_km, delivery_per_km_above_2,
              rider_base_flat_upto_2_km, rider_base_per_km_above_2
         FROM public.app_settings
        WHERE id = ANY($1::text[])
        ORDER BY id`,
      [SEEDED_SETTINGS.map((setting) => setting.id)],
    );

    expect(rows).toHaveLength(SEEDED_SETTINGS.length);
    for (const setting of SEEDED_SETTINGS) {
      const row = rows.find((r) => r.id === setting.id);
      expect(row, `missing app_settings row ${setting.id}`).toBeDefined();
      expect({
        id: row?.id,
        delivery_flat: Number(row?.delivery_flat_upto_2_km),
        delivery_per_km: Number(row?.delivery_per_km_above_2),
        rider_flat: Number(row?.rider_base_flat_upto_2_km),
        rider_per_km: Number(row?.rider_base_per_km_above_2),
      }).toEqual({
        id: setting.id,
        delivery_flat: setting.flat,
        delivery_per_km: setting.perKm,
        rider_flat: setting.flat,
        rider_per_km: setting.perKm,
      });
    }
  });

  it('creates the rider base pay check constraint and rejects an invalid pair', async () => {
    const constraint = await db.client.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated
         FROM pg_constraint
        WHERE conname = $1
          AND conrelid = 'public.app_settings'::regclass`,
      [CONSTRAINT_NAME],
    );
    expect(constraint.rows).toHaveLength(1);
    expect(constraint.rows[0].convalidated).toBe(true);

    await expect(
      db.client.query(
        `UPDATE public.app_settings
            SET rider_base_flat_upto_2_km = 20,
                rider_base_per_km_above_2 = 9
          WHERE id = 'global'`,
      ),
    ).rejects.toThrow(new RegExp(CONSTRAINT_NAME));

    const afterReject = await db.client.query<{
      rider_base_flat_upto_2_km: string;
      rider_base_per_km_above_2: string;
    }>(
      `SELECT rider_base_flat_upto_2_km, rider_base_per_km_above_2
         FROM public.app_settings
        WHERE id = 'global'`,
    );
    expect(Number(afterReject.rows[0].rider_base_flat_upto_2_km)).toBe(35);
    expect(Number(afterReject.rows[0].rider_base_per_km_above_2)).toBe(18);
  });

  it('leaves seeded order payout breakdown and settlement snapshots untouched', async () => {
    const order = await db.client.query<{
      delivery_fee: string;
      rider_earning: string;
      rider_base_pay: string;
      rider_return_pay: string;
      rider_peak_pay: string;
    }>(
      `SELECT delivery_fee, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay
         FROM public.orders
        WHERE id = $1`,
      [ORDER_ID],
    );
    expect(order.rows).toHaveLength(1);
    expect({
      delivery_fee: Number(order.rows[0].delivery_fee),
      rider_earning: Number(order.rows[0].rider_earning),
      rider_base_pay: Number(order.rows[0].rider_base_pay),
      rider_return_pay: Number(order.rows[0].rider_return_pay),
      rider_peak_pay: Number(order.rows[0].rider_peak_pay),
    }).toEqual({
      delivery_fee: 35,
      rider_earning: 47,
      rider_base_pay: 35,
      rider_return_pay: 4,
      rider_peak_pay: 8,
    });

    const settlement = await db.client.query<{
      total_deliveries: number;
      total_earnings: string;
      total_bonus: string;
      total_amount: string;
      delivered_base_pay: string;
      delivered_return_pay: string;
      delivered_peak_pay: string;
    }>(
      `SELECT total_deliveries, total_earnings, total_bonus, total_amount,
              delivered_base_pay, delivered_return_pay, delivered_peak_pay
         FROM public.rider_settlements
        WHERE id = $1`,
      [SETTLEMENT_ID],
    );
    expect(settlement.rows).toHaveLength(1);
    expect({
      total_deliveries: settlement.rows[0].total_deliveries,
      total_earnings: Number(settlement.rows[0].total_earnings),
      total_bonus: Number(settlement.rows[0].total_bonus),
      total_amount: Number(settlement.rows[0].total_amount),
      delivered_base_pay: Number(settlement.rows[0].delivered_base_pay),
      delivered_return_pay: Number(settlement.rows[0].delivered_return_pay),
      delivered_peak_pay: Number(settlement.rows[0].delivered_peak_pay),
    }).toEqual({
      total_deliveries: 3,
      total_earnings: 128,
      total_bonus: 5,
      total_amount: 133,
      delivered_base_pay: 80,
      delivered_return_pay: 20,
      delivered_peak_pay: 28,
    });
  });
});
