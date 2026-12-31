import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getWeeklyRiderPayouts } from '@/app/actions/ownerActions';
import { getSettlementHistory, settleWeeklyPayout } from '@/app/actions/settlementActions';
import { getCurrentWeekRange } from '@/lib/weekRange';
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
} from '../support/db';

const TAG = `IT-SBD-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

describe('settlement breakdown snapshots and weekly payout breakdown (DB integration)', () => {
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

  it('aggregates component sums in weekly payouts, treats legacy orders as base pay, and snapshots onto rider_settlements', async () => {
    const rider = await createRider({
      name: `${TAG}-RIDER-${uniqueSuffix()}`,
      phone: uniquePhone('83'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const { weekStart, weekEnd } = getCurrentWeekRange();
    const deliveredAt = new Date(`${weekStart}T10:00:00+05:30`).toISOString();

    const phone1 = uniquePhone('83');
    phones.push(phone1);
    const order1 = await seedOrder({
      customerName: `${TAG}-TRIP`,
      phone: phone1,
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      paymentMethod: 'cod',
      totalAmount: 260,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 67,
      riderBasePay: 40,
      riderReturnPay: 12,
      riderPeakPay: 15,
      distanceKm: 4,
      deliveredAt,
    });
    createdOrderIds.push(order1);

    // Legacy delivered order with NULL breakdown columns -> treated as base pay
    const phone2 = uniquePhone('83');
    phones.push(phone2);
    const order2 = await seedOrder({
      customerName: `${TAG}-LEGACY`,
      phone: phone2,
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      paymentMethod: 'cod',
      totalAmount: 230,
      deliveryFee: 30,
      riderId: rider.id,
      riderEarning: 30,
      riderBasePay: null,
      riderReturnPay: null,
      riderPeakPay: null,
      distanceKm: 2.5,
      deliveredAt,
    });
    createdOrderIds.push(order2);

    const { error: clearError } = await supabaseAdmin
      .from('rider_earnings')
      .delete()
      .eq('rider_id', rider.id);
    expect(clearError).toBeNull();

    await signInAdmin();
    const weekly = await getWeeklyRiderPayouts();
    expect(weekly.success, weekly.error).toBe(true);
    const riderRow = weekly.data?.find((r) => r.riderId === rider.id);
    expect(riderRow).toBeDefined();
    expect(riderRow?.weekDeliveries).toBe(2);
    expect(riderRow?.deliveredBasePay).toBe(70);
    expect(riderRow?.deliveredReturnPay).toBe(12);
    expect(riderRow?.deliveredPeakPay).toBe(15);
    expect(riderRow?.deliveredEarnings).toBe(97);
    expect(riderRow?.balance).toBe(97);

    const settled = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart,
      weekEnd,
      notes: `${TAG} snapshot`,
    });
    expect(settled.success, settled.success ? '' : settled.error).toBe(true);

    const { data: dbSettlement, error: dbErr } = await supabaseAdmin
      .from('rider_settlements')
      .select('delivered_base_pay, delivered_return_pay, delivered_peak_pay, total_earnings, total_amount')
      .eq('rider_id', rider.id)
      .eq('week_start', weekStart)
      .single();
    expect(dbErr).toBeNull();
    expect(Number(dbSettlement?.delivered_base_pay)).toBe(70);
    expect(Number(dbSettlement?.delivered_return_pay)).toBe(12);
    expect(Number(dbSettlement?.delivered_peak_pay)).toBe(15);
    expect(Number(dbSettlement?.total_earnings)).toBe(97);
    expect(Number(dbSettlement?.total_amount)).toBe(97);

    const history = await getSettlementHistory(rider.id);
    expect(history.success, history.error).toBe(true);
    expect(history.data).toHaveLength(1);
    expect(history.data?.[0]).toMatchObject({
      delivered_base_pay: 70,
      delivered_return_pay: 12,
      delivered_peak_pay: 15,
      cash_paid: 97,
      penalties_applied: 0,
      debt_carried: 0,
    });
  });

  it('preserves ADR 0002 penalty deduction, zero cash floor, and debt carry-forward with snapshotted components', async () => {
    const rider = await createRider({
      name: `${TAG}-PEN-RIDER-${uniqueSuffix()}`,
      phone: uniquePhone('84'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const weekStart = '2025-02-03';
    const weekEnd = '2025-02-09';
    const deliveredAt = '2025-02-05T12:00:00+05:30';

    const phone1 = uniquePhone('84');
    phones.push(phone1);
    const deliveredOrder = await seedOrder({
      customerName: `${TAG}-PEN-DELIV`,
      phone: phone1,
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      paymentMethod: 'cod',
      totalAmount: 240,
      deliveryFee: 32,
      riderId: rider.id,
      riderEarning: 59,
      riderBasePay: 32,
      riderReturnPay: 12,
      riderPeakPay: 15,
      distanceKm: 4,
      deliveredAt,
    });
    createdOrderIds.push(deliveredOrder);

    const phone2 = uniquePhone('84');
    phones.push(phone2);
    const cancelledOrder = await seedOrder({
      customerName: `${TAG}-PEN-CANC`,
      phone: phone2,
      orderStatus: 'cancelled',
      paymentStatus: 'paid',
      paymentMethod: 'cod',
      totalAmount: 200,
      deliveryFee: 20,
      riderId: rider.id,
    });
    createdOrderIds.push(cancelledOrder);

    const { error: returnError } = await supabaseAdmin.from('order_returns').insert({
      order_id: cancelledOrder,
      rider_id: rider.id,
      status: 'force_closed',
      return_leg_earning: 0,
      penalty_amount: 100,
      penalty_reason: `${TAG} penalty`,
      confirmed_at: '2025-02-06T12:00:00+05:30',
    });
    expect(returnError).toBeNull();

    const { error: clearFactError } = await supabaseAdmin
      .from('rider_earnings')
      .delete()
      .eq('rider_id', rider.id);
    expect(clearFactError).toBeNull();

    await signInAdmin();
    const res = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart,
      weekEnd,
      notes: `${TAG} penalty snapshot`,
    });
    expect(res.success, res.success ? '' : res.error).toBe(true);

    const { data: riderAfter } = await supabaseAdmin
      .from('riders')
      .select('total_settled, outstanding_penalty_debt')
      .eq('id', rider.id)
      .single();
    // Net = 59 - 100 = -41 -> cash paid 0, carried debt 41
    expect(Number(riderAfter?.total_settled)).toBe(0);
    expect(Number(riderAfter?.outstanding_penalty_debt)).toBe(41);

    const history = await getSettlementHistory(rider.id);
    expect(history.success, history.error).toBe(true);
    expect(history.data?.[0]).toMatchObject({
      delivered_base_pay: 32,
      delivered_return_pay: 12,
      delivered_peak_pay: 15,
      total_earnings: 59,
      cash_paid: 0,
      penalties_applied: 100,
      debt_carried: 41,
    });
  });
});
