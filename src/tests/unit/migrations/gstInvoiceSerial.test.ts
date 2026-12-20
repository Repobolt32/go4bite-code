import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs, { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const MIGRATIONS_DIR = join(process.cwd(), 'supabase', 'migrations');
const INVOICE_MIGRATION = '20261220000000_gst_invoice_serial.sql';

type Client = import('pg').Client;

interface PgHarness {
  client: Client;
  stop: () => Promise<void>;
}

async function startPostgres(prefix: string, portBase: number): Promise<PgHarness> {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const { Client: PgClient } = await import('pg');
  const dataDir = fs.mkdtempSync(join(os.tmpdir(), prefix));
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

async function insertOrder(client: Client, status = 'preparing'): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO public.orders
       (id, customer_name, customer_phone, delivery_address, items,
        total_amount, payment_method, payment_status, order_status)
     VALUES ($1, 'Test Customer', '9000000000', 'Test Address', '[]'::jsonb,
             100, 'online', 'paid', $2)`,
    [id, status],
  );
  return id;
}

describe('GST invoice serial migration (05-invoice-serial)', () => {
  let db: PgHarness;

  beforeAll(async () => {
    db = await startPostgres('gst-inv-serial-', 56950);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { replay } = require('../../../../scripts/replay-migrations.js') as {
      replay: (args: {
        dir: string;
        client: { query: (sql: string) => Promise<unknown> };
      }) => Promise<{ applied: number; total: number }>;
    };
    const { applied, total } = await replay({ dir: MIGRATIONS_DIR, client: db.client });
    expect(applied).toBe(total);
  }, 300000);

  afterAll(async () => {
    await db?.stop();
  });

  it('migration file exists and locks counter table + RPC to service_role', () => {
    expect(readdirSync(MIGRATIONS_DIR)).toContain(INVOICE_MIGRATION);
    const sql = readFileSync(join(MIGRATIONS_DIR, INVOICE_MIGRATION), 'utf8');
    expect(sql).toMatch(/SET\s+search_path\s*=\s*public\s*,\s*pg_temp/i);
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+TABLE\s+public\.invoice_fy_counters\s+FROM\s+PUBLIC/i);
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.allocate_order_invoice_number/i);
  });

  it('allocates sequential INV/<FY>/<NNNN> serials and reuses on reprint', async () => {
    const order1 = await insertOrder(db.client);
    const order2 = await insertOrder(db.client);

    const first = await db.client.query<{ invoice_number: string; invoice_fy: string }>(
      'SELECT * FROM public.allocate_order_invoice_number($1)',
      [order1],
    );
    expect(first.rows[0].invoice_number).toMatch(/^INV\/\d{2}-\d{2}\/0001$/);
    expect(first.rows[0].invoice_number.length).toBeLessThanOrEqual(16);

    // Reprint returns identical serial without incrementing counter
    const reprint = await db.client.query<{ invoice_number: string; invoice_fy: string }>(
      'SELECT * FROM public.allocate_order_invoice_number($1)',
      [order1],
    );
    expect(reprint.rows[0]).toEqual(first.rows[0]);

    const second = await db.client.query<{ invoice_number: string; invoice_fy: string }>(
      'SELECT * FROM public.allocate_order_invoice_number($1)',
      [order2],
    );
    expect(second.rows[0].invoice_number).toBe(`INV/${first.rows[0].invoice_fy}/0002`);
  });

  it('rejects cancelled orders and missing orders', async () => {
    const cancelled = await insertOrder(db.client, 'cancelled');
    await expect(
      db.client.query('SELECT * FROM public.allocate_order_invoice_number($1)', [cancelled]),
    ).rejects.toThrow(/cancelled/i);

    await expect(
      db.client.query('SELECT * FROM public.allocate_order_invoice_number($1)', [randomUUID()]),
    ).rejects.toThrow(/not found/i);
  });

  it('denies anon and authenticated access to invoice_fy_counters and allocator RPC', async () => {
    const order = await insertOrder(db.client);
    for (const role of ['anon', 'authenticated']) {
      await db.client.query(`SET ROLE ${role}`);
      try {
        await expect(
          db.client.query('SELECT * FROM public.invoice_fy_counters'),
        ).rejects.toThrow(/permission denied/i);
        await expect(
          db.client.query('SELECT * FROM public.allocate_order_invoice_number($1)', [order]),
        ).rejects.toThrow(/permission denied/i);
      } finally {
        await db.client.query('RESET ROLE');
      }
    }
  });
});
