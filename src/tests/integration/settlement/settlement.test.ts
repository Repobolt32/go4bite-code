import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { settleWeeklyPayout } from '@/app/actions/settlementActions';
import { mintAdminToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-SETTLE-${uniqueSuffix()}`;
const WEEK_START = '2025-01-06';
const WEEK_END = '2025-01-12';
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newRider() {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('82'),
    isOnline: true,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newDeliveredOrder(riderId: string, overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('81');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'delivered',
    paymentStatus: 'paid',
    paymentMethod: 'cod',
    totalAmount: 200,
    deliveryFee: 40,
    riderId,
    riderEarning: 30,
    distanceKm: 3,
    deliveredAt: '2025-01-08T12:00:00+05:30',
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function clearEarningFacts(riderId: string): Promise<void> {
  const { error } = await supabaseAdmin.from('rider_earnings').delete().eq('rider_id', riderId);
  if (error) throw new Error(`[integration] clear earning facts failed: ${error.message}`);
}

async function riderTotals(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_deliveries, total_earnings, total_settled, outstanding_penalty_debt')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`[integration] rider totals read failed: ${error?.message ?? 'no row'}`);
  return data as {
    total_deliveries: number;
    total_earnings: number;
    total_settled: number;
    outstanding_penalty_debt: number;
  };
}

describe('settleWeeklyPayout against the real settlement RPC', () => {
  beforeAll(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
    for (const riderId of createdRiderIds.splice(0)) {
      await deleteRider(riderId);
    }
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    for (const riderId of createdRiderIds) await deleteRider(riderId);
  });

  it('creates a settlement row, credits riders.total_settled once, and is idempotent on replay', async () => {
    const rider = await newRider();
    await newDeliveredOrder(rider.id, { riderEarning: 30 });
    await newDeliveredOrder(rider.id, { riderEarning: 45 });
    await clearEarningFacts(rider.id);
    await signInAdmin();

    const before = await riderTotals(rider.id);
    expect(Number(before.total_settled ?? 0)).toBe(0);

    const first = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      notes: `${TAG} first settle`,
    });
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    const settlement = first.data as {
      id: string;
      total_deliveries: number;
      total_earnings: number;
      total_amount: number;
    };

    expect(settlement.total_deliveries).toBe(2);
    expect(Number(settlement.total_earnings)).toBe(75);
    expect(Number(settlement.total_amount)).toBe(75);

    const { data: row, error: rowError } = await supabaseAdmin
      .from('rider_settlements')
      .select('*')
      .eq('rider_id', rider.id)
      .eq('week_start', WEEK_START)
      .single();
    expect(rowError).toBeNull();
    expect(Number(row?.total_earnings)).toBe(75);
    expect(Number(row?.total_deliveries)).toBe(2);
    expect(Number(row?.total_amount)).toBe(75);

    const afterFirst = await riderTotals(rider.id);
    expect(Number(afterFirst.total_settled)).toBe(75);

    // Re-settling the same week converges instead of double-crediting.
    const replay = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
    });
    expect(replay.success, replay.success ? '' : replay.error).toBe(true);
    if (replay.success) {
      expect(replay.data.id).toBe(settlement.id);
      expect(Number((replay.data as { total_amount: number }).total_amount)).toBe(75);
    }
    const { data: rows } = await supabaseAdmin
      .from('rider_settlements')
      .select('id')
      .eq('rider_id', rider.id)
      .eq('week_start', WEEK_START);
    expect(rows).toHaveLength(1);

    const afterReplay = await riderTotals(rider.id);
    expect(Number(afterReplay.total_settled)).toBe(75);
  });

  it('rejects unauthenticated settlement calls', async () => {
    const rider = await newRider();
    await newDeliveredOrder(rider.id);
    integrationRequest.reset();

    const result = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe('Unauthorized');

    const { data: rows } = await supabaseAdmin
      .from('rider_settlements')
      .select('id')
      .eq('rider_id', rider.id);
    expect(rows ?? []).toHaveLength(0);
    expect(Number((await riderTotals(rider.id)).total_settled ?? 0)).toBe(0);
  });

  it('rejects a non-Monday weekStart and an overlapping settlement window', async () => {
    const rider = await newRider();
    await signInAdmin();

    const badDate = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: '2025-01-07',
      weekEnd: WEEK_END,
    });
    expect(badDate.success).toBe(false);
    if (!badDate.success) expect(badDate.error).toMatch(/Monday/i);

    await newDeliveredOrder(rider.id, { riderEarning: 40 });
    await clearEarningFacts(rider.id);
    const first = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
    });
    expect(first.success, first.success ? '' : first.error).toBe(true);

    const overlap = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: '2024-12-30',
      weekEnd: '2025-01-15',
    });
    expect(overlap.success).toBe(false);
    if (!overlap.success) expect(overlap.error).toBe('Week overlaps an existing settlement for this rider');

    const { data: rows } = await supabaseAdmin
      .from('rider_settlements')
      .select('id')
      .eq('rider_id', rider.id);
    expect(rows ?? []).toHaveLength(1);
  });

  it('converges concurrent settlement RPC calls to a single credit', async () => {
    const rider = await newRider();
    const weekStart = '2025-02-03';
    const weekEnd = '2025-02-09';
    const args = {
      p_rider_id: rider.id,
      p_week_start: weekStart,
      p_week_end: weekEnd,
      p_total_deliveries: 2,
      p_total_earnings: 50,
      p_total_bonus: 0,
      p_notes: `${TAG} parallel`,
    };

    for (let round = 0; round < 3; round++) {
      const results = await Promise.all([
        supabaseAdmin.rpc('settle_rider_week_with_penalties', args),
        supabaseAdmin.rpc('settle_rider_week_with_penalties', args),
      ]);
      for (const result of results) {
        expect(result.error, result.error?.message).toBeNull();
      }
    }

    const { data: rows, error: rowsError } = await supabaseAdmin
      .from('rider_settlements')
      .select('total_amount')
      .eq('rider_id', rider.id)
      .eq('week_start', weekStart);
    expect(rowsError).toBeNull();
    expect(rows).toHaveLength(1);
    expect(Number(rows?.[0]?.total_amount)).toBe(50);

    const totals = await riderTotals(rider.id);
    expect(Number(totals.total_settled)).toBe(50);
  });

  it('refuses to settle a rider with an active in-flight order', async () => {
    const rider = await newRider();
    await newDeliveredOrder(rider.id, { riderEarning: 30 });
    const activeId = await newDeliveredOrder(rider.id, {
      orderStatus: 'out_for_delivery',
      paymentStatus: 'pending',
      riderEarning: 30,
      deliveredAt: null,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    expect(activeId).toBeTruthy();
    await clearEarningFacts(rider.id);
    await signInAdmin();

    const result = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe('Cannot settle: Rider has active orders in flight.');

    const { data: rows } = await supabaseAdmin
      .from('rider_settlements')
      .select('id')
      .eq('rider_id', rider.id);
    expect(rows ?? []).toHaveLength(0);
  });
});
