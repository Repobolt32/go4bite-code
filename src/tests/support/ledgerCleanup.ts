type PgClient = import('pg').Client;

async function withSettlementCleanupBypass(
  work: (client: PgClient) => Promise<void>,
): Promise<void> {
  const rawUrl = process.env.SUPABASE_DB_URL?.trim();
  if (!rawUrl) {
    throw new Error('[tests] SUPABASE_DB_URL is required to clean up settlement ledger fixtures');
  }
  const connectionString = rawUrl.includes(':5432') ? rawUrl.replace(':5432', ':6543') : rawUrl;
  const { Client } = await import('pg');
  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    await work(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

export async function deleteLedgerRowsForRider(riderId: string): Promise<void> {
  await withSettlementCleanupBypass(async (client) => {
    const requests = await client.query<{ id: string }>(
      'SELECT id FROM public.rider_settlement_requests WHERE rider_id = $1',
      [riderId],
    );
    const requestIds = requests.rows.map((row) => row.id);
    if (requestIds.length > 0) {
      await client.query(
        'UPDATE public.order_returns SET penalty_reserved_settlement_id = NULL WHERE penalty_reserved_settlement_id = ANY($1::uuid[])',
        [requestIds],
      );
    }
    await client.query(
      `DELETE FROM public.rider_settlement_allocations
        WHERE settlement_id IN (SELECT id FROM public.rider_settlement_requests WHERE rider_id = $1)
           OR earning_id IN (SELECT id FROM public.rider_earnings WHERE rider_id = $1)`,
      [riderId],
    );
    await client.query('DELETE FROM public.rider_payments WHERE rider_id = $1', [riderId]);
    await client.query('DELETE FROM public.rider_debt_movements WHERE rider_id = $1', [riderId]);
    await client.query('DELETE FROM public.rider_settlement_requests WHERE rider_id = $1', [riderId]);
    await client.query('DELETE FROM public.rider_earnings WHERE rider_id = $1', [riderId]);
  });
}

export async function deleteLedgerAllocationsForReturns(returnIds: string[]): Promise<void> {
  if (returnIds.length === 0) return;
  await withSettlementCleanupBypass(async (client) => {
    await client.query(
      'DELETE FROM public.rider_settlement_allocations WHERE penalty_return_id = ANY($1::uuid[])',
      [returnIds],
    );
  });
}
