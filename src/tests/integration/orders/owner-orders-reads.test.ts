import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as getAdminOrders } from '@/app/api/admin/orders/route';
import { readCompletedOrders } from '@/lib/completedOrdersRead';
import { readCancelledOrders } from '@/lib/cancelledOrdersRead';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import { readOwnerDashboardSnapshot } from '@/lib/ownerDashboardRead';
import { getTodayIstDate } from '@/lib/reportRange';
import { mintAdminToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteRider,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-READ-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function newOrder(overrides: Partial<SeedOrderInput> = {}): Promise<string> {
  const phone = uniquePhone('75');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG} FIXTURE`,
    phone,
    orderStatus: 'confirmed',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    distanceKm: 3,
    lat: 24.81,
    lng: 85.01,
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function patchOrder(id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', id);
  if (error) throw new Error(`[integration] patch order ${id}: ${error.message}`);
}

async function seedPendingReturn(orderId: string, riderId: string): Promise<void> {
  const restaurantId = await resolveRestaurantId();
  const { error } = await supabaseAdmin.from('order_returns').insert({
    order_id: orderId,
    rider_id: riderId,
    restaurant_id: restaurantId,
    status: 'pending',
    return_leg_earning: 24,
  });
  if (error) throw new Error(`[integration] seed order_returns: ${error.message}`);
}

function emptySnapshotOptions() {
  return {
    includeOrders: false,
    includeRecommendations: false,
    includeLostBatchAlerts: false,
    includePendingReturns: false,
    includeUsage: false,
  } as const;
}

async function fingerprint(): Promise<string> {
  const snapshot = await readOwnerDashboardSnapshot(emptySnapshotOptions());
  expect(snapshot.success).toBe(true);
  return snapshot.data?.cancelledFingerprint ?? '';
}

async function deleteOrdersBatch(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await supabaseAdmin.from('order_return_otps').delete().in('order_id', ids);
  await supabaseAdmin.from('order_returns').delete().in('order_id', ids);
  await supabaseAdmin.from('order_pickup_otps').delete().in('order_id', ids);
  await supabaseAdmin.from('order_pickup_codes').delete().in('order_id', ids);
  await supabaseAdmin.from('whatsapp_outbox').delete().in('order_id', ids);
  await supabaseAdmin.from('order_items').delete().in('order_id', ids);
  const { error } = await supabaseAdmin.from('orders').delete().in('id', ids);
  if (error) throw new Error(`[integration] batch delete orders: ${error.message}`);
}

afterEach(async () => {
  integrationRequest.reset();
  await deleteOrdersBatch(createdOrderIds.splice(0));
  for (const phone of phones.splice(0)) {
    await deleteCustomerByPhones([phone]);
  }
  for (const riderId of createdRiderIds.splice(0)) {
    await deleteRider(riderId);
  }
});

describe('owner orders reads against the real DB', () => {
  it('active read returns active statuses only, excludes cancelled/returns, and caps at 50 active rows', async () => {
    const baseMs = Date.now();
    const activeIds: string[] = [];
    const statuses = ['preparing', 'ready', 'out_for_delivery'];
    const seeded = await Promise.all(
      Array.from({ length: 52 }, async (_, i) => {
        const status = statuses[i % statuses.length];
        const id = await newOrder({
          customerName: `${TAG} ACTIVE ${String(i).padStart(2, '0')}`,
          orderStatus: status,
          pickupOtpVerifiedAt:
            status === 'out_for_delivery' ? new Date(baseMs).toISOString() : undefined,
          createdAt: new Date(baseMs + (52 - i) * 60_000).toISOString(),
          updatedAt: new Date(baseMs + (52 - i) * 60_000).toISOString(),
        });
        return id;
      }),
    );
    activeIds.push(...seeded);
    const cancelledId = await newOrder({
      customerName: `${TAG} CANCELLED NEWER`,
      orderStatus: 'cancelled',
      cancellationStage: 1,
      cancellationRefundAmount: 0,
      createdAt: new Date(baseMs + 120 * 60_000).toISOString(),
    });
    await patchOrder(cancelledId, {
      cancelled_by: 'owner',
      cancel_reason: 'Active cap must exclude cancelled',
    });

    const result = await readOwnerOrders({});
    expect(result.success).toBe(true);
    const rows = result.data ?? [];
    expect(rows).toHaveLength(50);
    expect(rows.some((row) => row.id === cancelledId)).toBe(false);
    expect(rows.every((row) => ['confirmed', 'preparing', 'ready', 'out_for_delivery'].includes(row.order_status))).toBe(true);
    for (const id of activeIds.slice(0, 50)) {
      expect(rows.some((row) => row.id === id)).toBe(true);
    }
    expect(rows.some((row) => row.id === activeIds[50])).toBe(false);
    expect(rows.some((row) => row.id === activeIds[51])).toBe(false);

    // Released confirmed orders remain readable and are not hidden by the cap.
    const confirmedId = await newOrder({
      customerName: `${TAG} CONFIRMED RELEASED`,
      orderStatus: 'confirmed',
      createdAt: new Date(baseMs - 10 * 60_000).toISOString(),
    });
    const confirmed = await readOwnerOrders({
      statusFilter: 'confirmed',
      query: `${TAG} CONFIRMED`,
    });
    expect(confirmed.success).toBe(true);
    expect((confirmed.data ?? []).map((row) => row.id)).toContain(confirmedId);
  });

  it('default unresolved-cancelled read includes pending returns and unsettled online refunds, excludes settled/deleted/active, and includes returns + rider info', async () => {
    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone('74'),
    });
    createdRiderIds.push(rider.id);

    const pendingReturnId = await newOrder({
      customerName: `${TAG} BASE PENDING`,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: rider.id,
      cancellationStage: 3,
      cancellationRefundAmount: 0,
    });
    await patchOrder(pendingReturnId, { cancelled_by: 'customer', cancel_reason: 'Too slow' });
    await seedPendingReturn(pendingReturnId, rider.id);

    const queuedId = await newOrder({
      customerName: `${TAG} BASE QUEUED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
    });
    const processingId = await newOrder({
      customerName: `${TAG} BASE PROCESSING`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'refund_processing',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
    });
    await patchOrder(processingId, { refund_status: 'processing' });
    const failedId = await newOrder({
      customerName: `${TAG} BASE FAILED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
    });
    await patchOrder(failedId, { refund_status: 'failed' });

    const settledOnlineId = await newOrder({
      customerName: `${TAG} BASE SETTLED ONLINE`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'refunded',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
    });
    await patchOrder(settledOnlineId, { refund_status: 'refunded', refunded_amount: 120 });
    const settledCodId = await newOrder({
      customerName: `${TAG} BASE SETTLED COD`,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      cancellationStage: 1,
      cancellationRefundAmount: 0,
    });
    const deletedId = await newOrder({
      customerName: `${TAG} BASE DELETED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
    });
    await patchOrder(deletedId, { deleted_at: new Date().toISOString() });
    const activeId = await newOrder({
      customerName: `${TAG} BASE ACTIVE`,
      orderStatus: 'preparing',
    });

    const result = await readCancelledOrders();
    expect(result.success, result.success ? '' : result.error).toBe(true);
    if (!result.success) return;

    const ids = result.data.orders.map((order) => order.id);
    for (const id of [pendingReturnId, queuedId, processingId, failedId]) {
      expect(ids).toContain(id);
    }
    for (const id of [settledOnlineId, settledCodId, deletedId, activeId]) {
      expect(ids).not.toContain(id);
    }
    expect(result.data.returns[pendingReturnId]?.status).toBe('pending');
    const pendingCard = result.data.orders.find((order) => order.id === pendingReturnId);
    expect(pendingCard?.riders).toEqual({ name: rider.name, phone: rider.phone });
  });

  it('cancelled search covers all non-deleted cancelled orders (settled + unresolved) across friendly id/name/phone, ignores the All Orders window, paginates 15/page, sanitizes delimiters, and clear restores unresolved default', async () => {
    const searchTag = `${TAG}SRCH`;
    const baseMs = Date.now();
    const allSearchIds: string[] = [];
    const wantedNames = new Map<string, string>();
    for (let i = 0; i < 17; i += 1) {
      const isUnresolved = i % 3 === 0;
      const phone = uniquePhone('73');
      phones.push(phone);
      const id = await seedOrder({
        customerName: `${searchTag} CUST ${String(i).padStart(2, '0')}`,
        phone,
        orderStatus: 'cancelled',
        paymentMethod: isUnresolved ? 'online' : 'cod',
        paymentStatus: isUnresolved ? 'requires_refund' : 'pending',
        cancellationStage: 1,
        cancellationRefundAmount: isUnresolved ? 100 : 0,
        createdAt: new Date(baseMs - i * 60_000).toISOString(),
      });
      createdOrderIds.push(id);
      allSearchIds.push(id);
      wantedNames.set(id, phone);
      const friendly = `${TAG}-F${String(i).padStart(2, '0')}`;
      await patchOrder(id, {
        friendly_id: friendly,
        cancelled_by: i % 2 === 0 ? 'customer' : 'owner',
        cancel_reason: isUnresolved ? 'Refund queued' : 'No refund due',
        ...(isUnresolved
          ? {}
          : i % 2 === 0
            ? { refund_status: 'refunded', payment_status: 'refunded', refunded_amount: 100 }
            : {}),
      });
    }
    const oldId = await newOrder({
      customerName: `${searchTag} OLD`,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      cancellationStage: 1,
      cancellationRefundAmount: 0,
      createdAt: new Date(baseMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await patchOrder(oldId, {
      friendly_id: `${TAG}-OLD`,
      cancelled_by: 'customer',
      cancel_reason: 'Old settled',
    });
    const deletedId = await newOrder({
      customerName: `${searchTag} DELETED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancellationStage: 1,
      cancellationRefundAmount: 100,
    });
    await patchOrder(deletedId, { deleted_at: new Date().toISOString() });

    const page1 = await readCancelledOrders({ query: searchTag, page: 1 });
    expect(page1.success, page1.success ? '' : page1.error).toBe(true);
    if (!page1.success) return;
    expect(page1.data.query).toBe(searchTag);
    expect(page1.data.orders).toHaveLength(15);
    expect(page1.data.nextPage).toBe(2);
    expect(page1.data.orders.some((o) => o.id === deletedId)).toBe(false);

    const page2 = await readCancelledOrders({ query: searchTag, page: 2 });
    expect(page2.success).toBe(true);
    if (!page2.success) return;
    expect(page2.data.orders).toHaveLength(3);
    expect(page2.data.nextPage).toBeNull();

    const combined = [...page1.data.orders, ...page2.data.orders];
    expect(combined.map((o) => o.id).sort()).toEqual([...allSearchIds, oldId].sort());
    // Newest first by placed timestamp; ties by id descending.
    for (let i = 1; i < combined.length; i += 1) {
      const prev = combined[i - 1];
      const next = combined[i];
      const prevMs = Date.parse(prev.created_at ?? '');
      const nextMs = Date.parse(next.created_at ?? '');
      expect(prevMs).toBeGreaterThanOrEqual(nextMs);
      if (prevMs === nextMs) {
        expect(String(prev.id) > String(next.id)).toBe(true);
      }
    }
    // Unresolved matches keep fields needed for Case 1 controls; settled keep refund fields.
    const unresolvedMatch = combined.find((o) => o.id === allSearchIds[0]);
    expect(unresolvedMatch?.payment_status).toBe('requires_refund');
    expect(Number(unresolvedMatch?.cancellation_refund_amount)).toBe(100);
    const settledMatch = combined.find((o) => o.id === allSearchIds[1]);
    expect(settledMatch?.payment_status).toBe('pending');
    expect(settledMatch?.payment_method).toBe('cod');

    // Search by friendly_id and phone.
    const byFriendly = await readCancelledOrders({ query: `${TAG}-F05` });
    expect(byFriendly.success).toBe(true);
    if (byFriendly.success) {
      expect(byFriendly.data.orders.map((o) => o.id)).toContain(allSearchIds[5]);
    }
    const phoneOfThree = wantedNames.get(allSearchIds[3])!;
    const byPhone = await readCancelledOrders({ query: phoneOfThree });
    expect(byPhone.success).toBe(true);
    if (byPhone.success) {
      expect(byPhone.data.orders.map((o) => o.id)).toContain(allSearchIds[3]);
    }

    // Delimiter characters are sanitized without breaking the filter.
    const withDelims = await readCancelledOrders({ query: `,(${searchTag}),` });
    expect(withDelims.success, withDelims.success ? '' : withDelims.error).toBe(true);
    if (withDelims.success) {
      expect(withDelims.data.query).toBe(searchTag);
      expect(withDelims.data.orders.length).toBe(15);
    }

    // Clear restores unresolved-only default: settled search rows disappear,
    // unresolved search rows remain.
    const cleared = await readCancelledOrders({});
    expect(cleared.success).toBe(true);
    if (cleared.success) {
      const clearedIds = cleared.data.orders.map((o) => o.id);
      expect(clearedIds).toContain(allSearchIds[0]);
      expect(clearedIds).not.toContain(allSearchIds[1]);
      expect(clearedIds).not.toContain(oldId);
    }
  });

  it('All Orders returns delivered + settled cancelled only, orders newest-first, paginates 15/page, defaults to 7 IST days, honours explicit ranges/search, and excludes unresolved/deleted', async () => {
    const now = new Date();
    const todayIst = getTodayIstDate(now);
    const insideCreatedAt = new Date(now.getTime() - 60 * 60 * 1000);
    const insideDate = getTodayIstDate(insideCreatedAt);
    const oldCreatedAt = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);
    const oldDate = getTodayIstDate(oldCreatedAt);

    const deliveredId = await newOrder({
      customerName: `${TAG} ALL DELIVERED`,
      orderStatus: 'delivered',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      createdAt: insideCreatedAt.toISOString(),
      deliveredAt: new Date(insideCreatedAt.getTime() + 20 * 60_000).toISOString(),
    });
    const settledCodId = await newOrder({
      customerName: `${TAG} ALL SETTLED COD`,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      cancellationStage: 1,
      cancellationRefundAmount: 0,
      createdAt: new Date(insideCreatedAt.getTime() - 60_000).toISOString(),
    });
    const settledOnlineId = await newOrder({
      customerName: `${TAG} ALL SETTLED ONLINE`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'refunded',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
      createdAt: new Date(insideCreatedAt.getTime() - 120_000).toISOString(),
    });
    await patchOrder(settledOnlineId, {
      refund_status: 'refunded',
      refunded_amount: 120,
      cancelled_by: 'customer',
      cancel_reason: 'Settled refund',
    });
    const unresolvedId = await newOrder({
      customerName: `${TAG} ALL UNRESOLVED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancellationStage: 2,
      cancellationRefundAmount: 120,
      createdAt: insideCreatedAt.toISOString(),
    });
    const deletedId = await newOrder({
      customerName: `${TAG} ALL DELETED`,
      orderStatus: 'delivered',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      createdAt: insideCreatedAt.toISOString(),
    });
    await patchOrder(deletedId, { deleted_at: new Date().toISOString() });
    const oldDeliveredId = await newOrder({
      customerName: `${TAG} ALL OLD DELIVERED`,
      orderStatus: 'delivered',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      createdAt: oldCreatedAt.toISOString(),
      deliveredAt: new Date(oldCreatedAt.getTime() + 30 * 60_000).toISOString(),
    });

    const dayResult = await readCompletedOrders({
      query: TAG,
      start: insideDate,
      end: insideDate,
    });
    expect(dayResult.success, dayResult.success ? '' : dayResult.error).toBe(true);
    if (!dayResult.success) return;
    const dayIds = dayResult.data.orders.map((o) => o.id);
    expect(dayIds).toContain(deliveredId);
    expect(dayIds).toContain(settledCodId);
    expect(dayIds).toContain(settledOnlineId);
    expect(dayIds).not.toContain(unresolvedId);
    expect(dayIds).not.toContain(deletedId);
    expect(dayIds).not.toContain(oldDeliveredId);
    expect(dayResult.data.start).toBe(insideDate);
    expect(dayResult.data.end).toBe(insideDate);
    const settledRefund = dayResult.data.orders.find((o) => o.id === settledOnlineId);
    expect(settledRefund?.payment_status).toBe('refunded');
    expect(settledRefund?.refund_status).toBe('refunded');
    expect(Number(settledRefund?.refunded_amount)).toBe(120);

    // Default range is the last 7 IST days and includes today's rows, excludes 15-day-old rows.
    const defaultResult = await readCompletedOrders({ query: TAG });
    expect(defaultResult.success).toBe(true);
    if (defaultResult.success) {
      expect(defaultResult.data.start).toBeDefined();
      expect(defaultResult.data.end).toBe(todayIst);
      expect(defaultResult.data.orders.map((o) => o.id)).toContain(deliveredId);
      expect(defaultResult.data.orders.map((o) => o.id)).not.toContain(oldDeliveredId);
    }

    // Explicit older range finds the older row.
    const oldResult = await readCompletedOrders({ query: TAG, start: oldDate, end: oldDate });
    expect(oldResult.success).toBe(true);
    if (oldResult.success) {
      expect(oldResult.data.orders.map((o) => o.id)).toContain(oldDeliveredId);
    }

    // 15/page ordering + next page over a same-prefix pagination fixture.
    const pageTag = `${TAG}PAGE`;
    const pageCreatedAt = new Date(insideCreatedAt.getTime() - 60_000).toISOString();
    const pageIds = await Promise.all(
      Array.from({ length: 17 }, (_, i) =>
        newOrder({
          customerName: `${pageTag} ORDER ${String(i).padStart(2, '0')}`,
          orderStatus: 'delivered',
          paymentMethod: 'cod',
          paymentStatus: 'pending',
          createdAt: pageCreatedAt,
          deliveredAt: pageCreatedAt,
        }),
      ),
    );
    const p1 = await readCompletedOrders({
      query: pageTag,
      start: insideDate,
      end: insideDate,
      page: 1,
    });
    expect(p1.success).toBe(true);
    if (!p1.success) return;
    expect(p1.data.orders).toHaveLength(15);
    expect(p1.data.nextPage).toBe(2);
    const p2 = await readCompletedOrders({
      query: pageTag,
      start: insideDate,
      end: insideDate,
      page: 2,
    });
    expect(p2.success).toBe(true);
    if (!p2.success) return;
    expect(p2.data.orders).toHaveLength(2);
    expect(p2.data.nextPage).toBeNull();
    expect([...p1.data.orders, ...p2.data.orders].map((o) => o.id).sort()).toEqual([...pageIds].sort());
    const sortedExpected = [...pageIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    expect(p1.data.orders.map((o) => o.id)).toEqual(sortedExpected.slice(0, 15));
    expect(p2.data.orders.map((o) => o.id)).toEqual(sortedExpected.slice(15));
  });

  it('All Orders paginates over settled membership, not raw rows, when unresolved cancelled rows precede delivered rows', async () => {
    const now = new Date();
    const mixTag = `${TAG}-MIX`;
    const mixDate = getTodayIstDate(now);
    const anchor = new Date(`${mixDate}T12:00:00+05:30`);
    const deliveredBase = new Date(anchor.getTime() - 10 * 60 * 1000);
    const unresolvedBase = new Date(anchor.getTime() + 5 * 60 * 1000);
    const deliveredIds: string[] = [];
    for (let i = 0; i < 17; i += 1) {
      deliveredIds.push(
        await newOrder({
          customerName: `${mixTag} DELIVERED ${String(i).padStart(2, '0')}`,
          orderStatus: 'delivered',
          paymentMethod: 'cod',
          paymentStatus: 'pending',
          createdAt: new Date(deliveredBase.getTime() - i * 1000).toISOString(),
          deliveredAt: new Date(deliveredBase.getTime() - i * 1000).toISOString(),
        }),
      );
    }
    const unresolvedIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      unresolvedIds.push(
        await newOrder({
          customerName: `${mixTag} UNRESOLVED ${i}`,
          orderStatus: 'cancelled',
          paymentMethod: 'online',
          paymentStatus: 'requires_refund',
          cancellationStage: 2,
          cancellationRefundAmount: 100,
          createdAt: new Date(unresolvedBase.getTime() + (10 - i) * 1000).toISOString(),
        }),
      );
    }
    const page1 = await readCompletedOrders({
      query: mixTag,
      start: mixDate,
      end: mixDate,
      page: 1,
    });
    expect(page1.success, page1.success ? '' : page1.error).toBe(true);
    if (!page1.success) return;
    expect(page1.data.orders).toHaveLength(15);
    expect(page1.data.nextPage).toBe(2);
    expect(page1.data.orders.map((o) => o.id)).toEqual(deliveredIds.slice(0, 15));

    const page2 = await readCompletedOrders({
      query: mixTag,
      start: mixDate,
      end: mixDate,
      page: 2,
    });
    expect(page2.success, page2.success ? '' : page2.error).toBe(true);
    if (!page2.success) return;
    expect(page2.data.orders).toHaveLength(2);
    expect(page2.data.nextPage).toBeNull();
    expect(page2.data.orders.map((o) => o.id)).toEqual(deliveredIds.slice(15));

    const combined = [...page1.data.orders, ...page2.data.orders].map((o) => o.id);
    expect(new Set(combined).size).toBe(17);
    expect(combined.sort()).toEqual([...deliveredIds].sort());
    expect(combined.some((id) => unresolvedIds.includes(id))).toBe(false);
  });

  it('dashboard snapshot fingerprint is stable for unchanged unresolved cancelled state and changes on interval start, return progress, and settlement', async () => {
    const rider = await createRider({
      name: `${TAG}-FP-RIDER`,
      phone: uniquePhone('72'),
    });
    createdRiderIds.push(rider.id);

    const pendingReturnId = await newOrder({
      customerName: `${TAG} FP PENDING`,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: rider.id,
      cancellationStage: 3,
      cancellationRefundAmount: 0,
    });
    await patchOrder(pendingReturnId, { cancelled_by: 'customer', cancel_reason: 'FP return' });
    await seedPendingReturn(pendingReturnId, rider.id);

    const a = await fingerprint();
    const b = await fingerprint();
    expect(a).toBeTruthy();
    expect(b).toBe(a);

    const { data: returnRow, error: returnError } = await supabaseAdmin
      .from('order_returns')
      .select('id')
      .eq('order_id', pendingReturnId)
      .single();
    if (returnError || !returnRow) throw new Error('missing return row');
    const { error: doneError } = await supabaseAdmin
      .from('order_returns')
      .update({ status: 'returned', confirmed_by: 'owner', handed_back_at: new Date().toISOString() })
      .eq('id', returnRow.id as string);
    if (doneError) throw new Error(doneError.message);
    const c = await fingerprint();
    expect(c).not.toBe(b);

    // Starting an unsettled online refund adds a new unresolved order.
    const queuedId = await newOrder({
      customerName: `${TAG} FP QUEUED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancellationStage: 2,
      cancellationRefundAmount: 100,
    });
    const d = await fingerprint();
    expect(d).not.toBe(c);

    // Settling it removes it from the unresolved set and changes the fingerprint again.
    await patchOrder(queuedId, {
      payment_status: 'refunded',
      refund_status: 'refunded',
      refunded_amount: 100,
    });
    const e = await fingerprint();
    expect(e).not.toBe(d);
  });

  it('GET /api/admin/orders keeps cancelled_q separate from All Orders q and serves no-store', async () => {
    integrationRequest.setCookie('admin_session', await mintAdminToken());
    const cancelledId = await newOrder({
      customerName: `${TAG} ROUTE CANCELLED`,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancellationStage: 2,
      cancellationRefundAmount: 90,
    });
    await patchOrder(cancelledId, { friendly_id: `${TAG}-ROUTE` });

    const cancelledRes = await getAdminOrders(
      new NextRequest(
        `http://localhost/api/admin/orders?view=cancelled&q=not-matching&cancelled_q=${encodeURIComponent(TAG)}`,
      ),
    );
    expect(cancelledRes.status).toBe(200);
    expect(cancelledRes.headers.get('cache-control')).toBe('no-store');
    const cancelledBody = (await cancelledRes.json()) as {
      success: boolean;
      data: { orders: Array<{ id: string }> };
    };
    expect(cancelledBody.success).toBe(true);
    expect(cancelledBody.data.orders.some((o) => o.id === cancelledId)).toBe(true);

    const allRes = await getAdminOrders(
      new NextRequest(
        `http://localhost/api/admin/orders?view=all&q=${encodeURIComponent(TAG)}&cancelled_q=ignored`,
      ),
    );
    expect(allRes.status).toBe(200);
    expect(allRes.headers.get('cache-control')).toBe('no-store');
    const allBody = (await allRes.json()) as {
      success: boolean;
      data: { orders: Array<{ id: string }> };
    };
    expect(allBody.success).toBe(true);
    expect(allBody.data.orders.some((o) => o.id === cancelledId)).toBe(false);
  });
});
