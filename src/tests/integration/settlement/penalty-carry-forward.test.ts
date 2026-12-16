import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-PEN-${uniqueSuffix()}`;
const PENALTY = 100;
const WEEK_1_START = '2026-01-05';
const WEEK_1_END = '2026-01-11';
const WEEK_2_START = '2026-01-12';
const WEEK_2_END = '2026-01-18';
const WEEK_3_START = '2026-01-19';
const WEEK_3_END = '2026-01-25';

const createdRiderIds: string[] = [];
const createdOrderIds: string[] = [];
const phones: string[] = [];

interface PenaltyFixture {
  riderId: string;
  orderId: string;
  returnId: string;
}

interface SettlementResult {
  total_amount: number;
  total_earnings: number;
  penalty_total: number;
  outstanding_penalty_debt: number;
}

async function seedPenaltyFixture(): Promise<PenaltyFixture> {
  const suffix = uniqueSuffix();
  const rider = await createRider({
    name: `${TAG}-RIDER-${suffix}`,
    phone: uniquePhone('80'),
    isOnline: true,
  });
  createdRiderIds.push(rider.id);

  const phone = uniquePhone('80');
  phones.push(phone);
  const orderId = await seedOrder({
    customerName: `${TAG}-ORDER-${suffix}`,
    phone,
    orderStatus: 'cancelled',
    paymentMethod: 'cod',
    paymentStatus: 'paid',
    totalAmount: 240,
    deliveryFee: 40,
    riderId: rider.id,
  });
  createdOrderIds.push(orderId);

  const { data: ret, error } = await supabaseAdmin
    .from('order_returns')
    .insert({
      order_id: orderId,
      rider_id: rider.id,
      status: 'force_closed',
      return_leg_earning: 0,
      penalty_amount: PENALTY,
      penalty_reason: `${TAG} penalty`,
      confirmed_at: '2026-01-07T10:00:00Z',
    })
    .select('id')
    .single();
  if (error || !ret) {
    throw new Error(`[integration] seed order_returns: ${error?.message ?? 'no row'}`);
  }
  return { riderId: rider.id, orderId, returnId: ret.id as string };
}

async function settle(
  riderId: string,
  weekStart: string,
  weekEnd: string,
  earnings: number
): Promise<SettlementResult> {
  const { data, error } = await supabaseAdmin.rpc('settle_rider_week_with_penalties', {
    p_rider_id: riderId,
    p_week_start: weekStart,
    p_week_end: weekEnd,
    p_total_deliveries: 0,
    p_total_earnings: earnings,
    p_total_bonus: 0,
    p_notes: TAG,
  });
  if (error) throw new Error(`[integration] settle_rider_week_with_penalties: ${error.message}`);
  return data as SettlementResult;
}

async function riderState(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_settled, total_earnings, outstanding_penalty_debt')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`[integration] rider read: ${error?.message ?? 'no row'}`);
  return {
    totalSettled: Number(data.total_settled ?? 0),
    totalEarnings: Number(data.total_earnings ?? 0),
    debt: Number(data.outstanding_penalty_debt ?? 0),
  };
}

async function settlementRow(riderId: string, weekStart: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_settlements')
    .select('id, total_amount, total_earnings, total_bonus, total_deliveries')
    .eq('rider_id', riderId)
    .eq('week_start', weekStart)
    .single();
  if (error || !data) throw new Error(`[integration] settlement read: ${error?.message ?? 'no row'}`);
  return data as {
    id: string;
    total_amount: number;
    total_earnings: number;
    total_bonus: number;
    total_deliveries: number;
  };
}

describe('penalty carry-forward engine against the real DB', () => {
  afterEach(async () => {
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

  it('settles a zero-earnings penalized week: cash 0, debt 100, marker applied once', async () => {
    const { riderId, returnId } = await seedPenaltyFixture();

    const result = await settle(riderId, WEEK_1_START, WEEK_1_END, 0);
    expect(Number(result.total_amount)).toBe(0);
    expect(Number(result.total_earnings)).toBe(0);
    expect(Number(result.penalty_total)).toBe(PENALTY);
    expect(Number(result.outstanding_penalty_debt)).toBe(PENALTY);

    const settlement = await settlementRow(riderId, WEEK_1_START);
    expect(Number(settlement.total_amount)).toBe(0);
    expect(Number(settlement.total_earnings)).toBe(0);
    expect(Number(settlement.total_bonus)).toBe(0);

    const state = await riderState(riderId);
    expect(state.totalSettled).toBe(0);
    expect(state.debt).toBe(PENALTY);

    const { data: ret, error } = await supabaseAdmin
      .from('order_returns')
      .select('penalty_applied_at, penalty_applied_settlement_id')
      .eq('id', returnId)
      .single();
    expect(error).toBeNull();
    expect(ret?.penalty_applied_at).toBeTruthy();
    expect(ret?.penalty_applied_settlement_id).toBe(settlement.id);
  });

  it('later earnings reduce outstanding debt and pay out the surplus', async () => {
    const { riderId } = await seedPenaltyFixture();

    const zeroWeek = await settle(riderId, WEEK_1_START, WEEK_1_END, 0);
    expect(Number(zeroWeek.outstanding_penalty_debt)).toBe(PENALTY);

    const partial = await settle(riderId, WEEK_2_START, WEEK_2_END, 40);
    expect(Number(partial.total_amount)).toBe(0);
    expect(Number(partial.outstanding_penalty_debt)).toBe(PENALTY - 40);
    expect((await riderState(riderId)).debt).toBe(PENALTY - 40);

    const absorbing = await settle(riderId, WEEK_3_START, WEEK_3_END, 100);
    expect(Number(absorbing.total_amount)).toBe(100 - (PENALTY - 40));
    expect(Number(absorbing.outstanding_penalty_debt)).toBe(0);

    const state = await riderState(riderId);
    expect(state.totalSettled).toBe(40);
    expect(state.debt).toBe(0);
  });

  it('re-settling an applied week is idempotent and never double-counts the penalty', async () => {
    const { riderId } = await seedPenaltyFixture();

    await settle(riderId, WEEK_1_START, WEEK_1_END, 0);
    await settle(riderId, WEEK_2_START, WEEK_2_END, 40);
    await settle(riderId, WEEK_3_START, WEEK_3_END, 100);
    const before = await riderState(riderId);
    expect(before.totalSettled).toBe(40);

    const replay = await settle(riderId, WEEK_1_START, WEEK_1_END, 0);
    expect(Number(replay.total_amount)).toBe(0);
    expect(Number(replay.penalty_total)).toBe(0);
    expect(Number(replay.outstanding_penalty_debt)).toBe(0);

    const after = await riderState(riderId);
    expect(after.totalSettled).toBe(before.totalSettled);
    expect(after.debt).toBe(0);

    const { count, error: countError } = await supabaseAdmin
      .from('order_returns')
      .select('id', { count: 'exact', head: true })
      .eq('rider_id', riderId)
      .not('penalty_applied_settlement_id', 'is', null);
    expect(countError).toBeNull();
    expect(count).toBe(1);

    const { data: settlements, error: settlementsError } = await supabaseAdmin
      .from('rider_settlements')
      .select('total_amount, total_earnings, total_bonus, total_deliveries')
      .eq('rider_id', riderId);
    expect(settlementsError).toBeNull();
    for (const row of settlements ?? []) {
      expect(Number(row.total_amount)).toBeGreaterThanOrEqual(0);
      expect(Number(row.total_earnings)).toBeGreaterThanOrEqual(0);
      expect(Number(row.total_bonus)).toBeGreaterThanOrEqual(0);
      expect(Number(row.total_deliveries)).toBeGreaterThanOrEqual(0);
    }
  });

  it('CHECK constraints reject negative money on riders and settlements', async () => {
    const { riderId } = await seedPenaltyFixture();
    await settle(riderId, WEEK_1_START, WEEK_1_END, 0);

    const debtError = await supabaseAdmin
      .from('riders')
      .update({ outstanding_penalty_debt: -1 })
      .eq('id', riderId);
    expect(debtError.error).not.toBeNull();

    const settledError = await supabaseAdmin
      .from('riders')
      .update({ total_settled: -1 })
      .eq('id', riderId);
    expect(settledError.error).not.toBeNull();

    const earningsError = await supabaseAdmin
      .from('riders')
      .update({ total_earnings: -1 })
      .eq('id', riderId);
    expect(earningsError.error).not.toBeNull();

    const settlement = await settlementRow(riderId, WEEK_1_START);
    const amountError = await supabaseAdmin
      .from('rider_settlements')
      .update({ total_amount: -1 })
      .eq('id', settlement.id);
    expect(amountError.error).not.toBeNull();

    const state = await riderState(riderId);
    expect(state.totalSettled).toBe(0);
    expect(state.totalEarnings).toBe(0);
    expect(state.debt).toBe(PENALTY);
  });
});
