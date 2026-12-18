import { supabaseAdmin } from '@/lib/supabaseAdmin';

export interface RiderHistoryRow {
  id: string;
  friendly_id: string | null;
  customer_name: string | null;
  delivery_address: string | null;
  distance_km: number | null;
  rider_earning: number | null;
  delivered_at: string | null;
  updated_at: string | null;
  order_status: string | null;
}

/**
 * Post-auth 24h trip history read shared between `getRider24HHistory`
 * (Server Action) and `GET /api/rider/history` (abortable HTTP route).
 */
export async function readRider24HHistory(riderId: string): Promise<RiderHistoryRow[]> {
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;

  // History must agree with Earnings and settlement: a cancelled trip the
  // rider was paid for is part of their money history, not a delivered-only
  // feed. Unpaid cancellations stay out; cancelled rows use updated_at because
  // cancelOrder clears delivered_at.
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(
      'id, friendly_id, customer_name, delivery_address, distance_km, rider_earning, delivered_at, updated_at, order_status',
    )
    .eq('rider_id', riderId)
    .in('order_status', ['delivered', 'cancelled'])
    .order('updated_at', { ascending: false })
    .limit(50);

  if (error) {
    throw new Error(error.message);
  }

  return ((data ?? []) as RiderHistoryRow[])
    .filter((row) => {
      if (row.order_status === 'cancelled') {
        // Only paid cancellations belong in a money history.
        if (!(Number(row.rider_earning ?? 0) > 0)) return false;
        return typeof row.updated_at === 'string' && Date.parse(row.updated_at) >= cutoffMs;
      }
      return typeof row.delivered_at === 'string' && Date.parse(row.delivered_at) >= cutoffMs;
    })
    .slice(0, 20);
}
