import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  getRiderDashboardData,
  getRiderEarningHistory,
} from '@/app/actions/riderActions.server';
import { getCurrentWeekRange } from '@/lib/weekRange';
import { mintRiderToken } from '../support/auth';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-STATS-${uniqueSuffix()}`;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

function istDateKey(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

async function newOrder(riderId: string, overrides: Partial<SeedOrderInput>) {
  const phone = uniquePhone('84');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'delivered',
    paymentMethod: 'cod',
    paymentStatus: 'paid',
    totalAmount: 250,
    deliveryFee: 40,
    riderId,
    distanceKm: 3,
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

describe('getRiderDashboardData stats cross-table earnings against hosted DB', () => {
  afterEach(async () => {
    await Promise.all(createdOrderIds.splice(0).map((id) => deleteOrder(id)));
    const ph = phones.splice(0);
    if (ph.length > 0) await deleteCustomerByPhones(ph);
    await Promise.all(createdRiderIds.splice(0).map((riderId) => deleteRider(riderId)));
  }, 30_000);

  afterAll(async () => {
    await Promise.all(createdOrderIds.splice(0).map((id) => deleteOrder(id)));
    const ph = phones.splice(0);
    if (ph.length > 0) await deleteCustomerByPhones(ph);
    await Promise.all(createdRiderIds.splice(0).map((riderId) => deleteRider(riderId)));
  }, 30_000);

  it('includes paid cancelled-after-pickup and confirmed return-leg earnings and matches Earnings gross totals', async () => {
    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone('83'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);
    const token = await mintRiderToken(rider);
    const restaurantId = await resolveRestaurantId();

    const nowMs = Date.now();
    const todayKey = istDateKey(nowMs);
    const todayStartMs = new Date(`${todayKey}T00:00:00+05:30`).getTime();
    const todayTs = new Date(todayStartMs + Math.floor((nowMs - todayStartMs) / 2)).toISOString();

    const { weekStart } = getCurrentWeekRange(new Date(nowMs));
    const weekStartMs = new Date(`${weekStart}T00:00:00+05:30`).getTime();
    const priorWeekTs = new Date(weekStartMs - 60_000).toISOString();
    const hasEarlierInWeek = todayKey > weekStart;
    const earlierWeekTs = new Date(todayStartMs - 60_000).toISOString();

    // Today: delivered (60, 4.5 km) + paid cancel (48) + confirmed return (48, penalty 20)
    await newOrder(rider.id, {
      orderStatus: 'delivered',
      riderEarning: 60,
      distanceKm: 4.5,
      deliveredAt: todayTs,
      updatedAt: todayTs,
    });
    const todayCancelOrderId = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 48,
      distanceKm: 4,
      updatedAt: todayTs,
    });
    const { error: todayRetErr } = await supabaseAdmin.from('order_returns').insert({
      order_id: todayCancelOrderId,
      rider_id: rider.id,
      restaurant_id: restaurantId,
      status: 'returned',
      return_leg_earning: 48,
      penalty_amount: 20,
      confirmed_at: todayTs,
    });
    if (todayRetErr) throw new Error(`seed today return failed: ${todayRetErr.message}`);

    // Unpaid cancel today -> adds 0; pending return -> excluded; force_closed -> excluded
    const unpaidCancelId = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 0,
      updatedAt: todayTs,
    });
    const { error: pendingRetErr } = await supabaseAdmin.from('order_returns').insert({
      order_id: unpaidCancelId,
      rider_id: rider.id,
      restaurant_id: restaurantId,
      status: 'pending',
      return_leg_earning: 90,
      penalty_amount: 0,
    });
    if (pendingRetErr) throw new Error(`seed pending return failed: ${pendingRetErr.message}`);

    const forceClosedOrderId = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 0,
      updatedAt: todayTs,
    });
    const { error: fcErr } = await supabaseAdmin.from('order_returns').insert({
      order_id: forceClosedOrderId,
      rider_id: rider.id,
      restaurant_id: restaurantId,
      status: 'force_closed',
      return_leg_earning: 75,
      penalty_amount: 100,
      confirmed_at: todayTs,
      force_closed_at: todayTs,
      force_close_reason: 'integration test',
    });
    if (fcErr) throw new Error(`seed force_closed return failed: ${fcErr.message}`);

    // Soft-deleted paid cancelled order -> its recorded earning stays intact (spec #219)
    const softDeletedOrderId = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 88,
      updatedAt: todayTs,
    });
    const { error: softDelErr } = await supabaseAdmin
      .from('orders')
      .update({ deleted_at: todayTs })
      .eq('id', softDeletedOrderId);
    if (softDelErr) throw new Error(`soft-delete order failed: ${softDelErr.message}`);

    // Out-of-window (prior week) delivered + cancelled + confirmed return -> excluded
    await newOrder(rider.id, {
      orderStatus: 'delivered',
      riderEarning: 110,
      distanceKm: 6,
      deliveredAt: priorWeekTs,
      updatedAt: priorWeekTs,
    });
    const priorCancelId = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 77,
      updatedAt: priorWeekTs,
    });
    const { error: priorRetErr } = await supabaseAdmin.from('order_returns').insert({
      order_id: priorCancelId,
      rider_id: rider.id,
      restaurant_id: restaurantId,
      status: 'returned',
      return_leg_earning: 55,
      penalty_amount: 0,
      confirmed_at: priorWeekTs,
    });
    if (priorRetErr) throw new Error(`seed prior return failed: ${priorRetErr.message}`);

    let earlierWeekEarnings = 0;
    let earlierWeekDeliveries = 0;
    if (hasEarlierInWeek) {
      await newOrder(rider.id, {
        orderStatus: 'delivered',
        riderEarning: 40,
        distanceKm: 2,
        deliveredAt: earlierWeekTs,
        updatedAt: earlierWeekTs,
      });
      const earlierCancelId = await newOrder(rider.id, {
        orderStatus: 'cancelled',
        cancellationStage: 3,
        riderEarning: 35,
        updatedAt: earlierWeekTs,
      });
      const { error: earlierRetErr } = await supabaseAdmin.from('order_returns').insert({
        order_id: earlierCancelId,
        rider_id: rider.id,
        restaurant_id: restaurantId,
        status: 'returned',
        return_leg_earning: 25,
        penalty_amount: 0,
        confirmed_at: earlierWeekTs,
      });
      if (earlierRetErr) throw new Error(`seed earlier return failed: ${earlierRetErr.message}`);
      earlierWeekEarnings = 40 + 35 + 25;
      earlierWeekDeliveries = 1;
    }

    const [dashboard, earnings] = await Promise.all([
      getRiderDashboardData(token, rider.id),
      getRiderEarningHistory(rider.id, token),
    ]);

    expect(dashboard.success, dashboard.error).toBe(true);
    expect(dashboard.stats).toBeDefined();
    expect(dashboard.stats?.todayDeliveries).toBe(1);
    expect(dashboard.stats?.todayDistanceKm).toBe(4.5);
    expect(dashboard.stats?.todayEarnings).toBe(60 + 48 + 48 + 88);
    expect(dashboard.stats?.weekDeliveries).toBe(1 + earlierWeekDeliveries);
    expect(dashboard.stats?.weekEarnings).toBe(60 + 48 + 48 + 88 + earlierWeekEarnings);

    expect(earnings.success).toBe(true);
    if (!earnings.success) return;

    const todayBucket = earnings.data.weekDays.find((d) => d.date === todayKey);
    expect(todayBucket).toBeDefined();
    const earningsTodayGross =
      (todayBucket?.deliveredEarnings ?? 0) +
      (todayBucket?.cancelledEarnings ?? 0) +
      (todayBucket?.otherEarnings ?? 0);
    const earningsWeekGross = earnings.data.weekDays.reduce(
      (sum, d) => sum + d.deliveredEarnings + d.cancelledEarnings + d.otherEarnings,
      0,
    );

    expect(dashboard.stats?.todayEarnings).toBe(earningsTodayGross);
    expect(dashboard.stats?.weekEarnings).toBe(earningsWeekGross);
  }, 30_000);
});
