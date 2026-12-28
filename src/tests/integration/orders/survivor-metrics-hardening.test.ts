import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 600,
    polyline: null,
  })),
  getGoogleMapsTripRouteData: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 600,
    polyline: null,
  })),
  getGoogleMapsRouteMatrixData: vi.fn(async () => null),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 600,
    polyline: null,
  })),
}));

import { reportPickupIssue } from '@/app/actions/riderActions.server';
import {
  payoutSnapshotArgs,
  soloMetrics,
  survivorSnapshotArgs,
  type BatchMember,
} from '@/lib/batchDissolution';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { resetRateLimits } from '@/lib/rateLimit';
import { getRestoCoordinates } from '@/lib/validation';
import { mintRiderToken } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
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

const TAG = `IT-SURVIVOR-METRICS-${uniqueSuffix()}`;

let restoreBaseline: () => Promise<void>;
const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

function resto() {
  return getRestoCoordinates();
}

function pastIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function futureIso(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

async function newRider() {
  const r = resto();
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
    currentLocation: { lat: r.lat, lng: r.lng },
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}): Promise<string> {
  const phone = uniquePhone('79');
  phones.push(phone);
  const r = resto();
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    restaurantId: await resolveRestaurantId(),
    distanceKm: 3,
    durationSeconds: 900,
    lat: r.lat + 0.004,
    lng: r.lng,
    prepDeadline: futureIso(30),
    etaMinutes: 20,
    createdAt: pastIso(20),
    foodReadyAt: pastIso(2),
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function patchOrder(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', orderId);
  if (error) throw new Error(`[integration] patch order ${orderId}: ${error.message}`);
}

async function readOrders(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const { data, error } = await supabaseAdmin.from('orders').select('*').in('id', ids);
  if (error) throw new Error(`[integration] read orders: ${error.message}`);
  return new Map((data ?? []).map((row) => [(row as { id: string }).id, row as Record<string, unknown>]));
}

async function createBatch(riderId: string, orderIds: string[]): Promise<string> {
  const batchId = randomUUID();
  const { error } = await supabaseAdmin.from('batches').insert({
    id: batchId,
    rider_id: riderId,
    order_ids: orderIds,
  });
  if (error) throw new Error(`[integration] create batch: ${error.message}`);
  createdBatchIds.push(batchId);
  return batchId;
}

async function batchExists(batchId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('batches')
    .select('id')
    .eq('id', batchId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read batch ${batchId}: ${error.message}`);
  return data != null;
}

async function assignHeld(orderId: string, riderId: string) {
  await patchOrder(orderId, {
    rider_id: riderId,
    rider_phone: '9000000001',
    rider_accepted_at: pastIso(15),
  });
}

async function setupBatchedPair(overrides: {
  stop1?: Partial<SeedOrderInput>;
  stop2?: Partial<SeedOrderInput>;
} = {}) {
  const rider = await newRider();
  const token = await mintRiderToken(rider);
  const r = resto();
  const stop1Id = await newOrder({
    distanceKm: 5,
    riderEarning: 75,
    riderBasePay: 60,
    riderReturnPay: 0,
    riderPeakPay: 15,
    lat: r.lat + 0.004,
    lng: r.lng,
    ...overrides.stop1,
  });
  const stop2Id = await newOrder({
    distanceKm: 3,
    riderEarning: 46,
    riderBasePay: 36,
    riderReturnPay: 0,
    riderPeakPay: 10,
    lat: r.lat + 0.009,
    lng: r.lng,
    ...overrides.stop2,
  });
  await assignHeld(stop1Id, rider.id);
  await assignHeld(stop2Id, rider.id);
  const batchId = await createBatch(rider.id, [stop1Id, stop2Id]);
  await patchOrder(stop1Id, { batch_id: batchId, batch_index: 1 });
  await patchOrder(stop2Id, { batch_id: batchId, batch_index: 2 });
  return { rider, token, stop1Id, stop2Id, batchId };
}

async function survivorMember(orderId: string): Promise<BatchMember> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .single();
  if (error || !data) {
    throw new Error(`[integration] read survivor ${orderId}: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as BatchMember;
}

async function buildReportParams(orderId: string, riderId: string, survivorId: string) {
  const config = await getRiderPayoutConfig();
  const survivor = await survivorMember(survivorId);
  const solo = await soloMetrics(survivor, config);
  return {
    p_order_id: orderId,
    p_rider_id: riderId,
    p_survivor_earning: solo.earning,
    p_survivor_base_pay: solo.basePay,
    p_survivor_return_pay: solo.returnPay,
    p_survivor_duration_seconds: solo.durationSeconds,
    p_survivor_eta_minutes: solo.etaMinutes,
    ...survivorSnapshotArgs(survivor),
    ...payoutSnapshotArgs(config),
  };
}

async function buildCancelParams(orderId: string, survivorId: string) {
  const config = await getRiderPayoutConfig();
  const survivor = await survivorMember(survivorId);
  const solo = await soloMetrics(survivor, config);
  return {
    p_order_id: orderId,
    p_survivor_earning: solo.earning,
    p_survivor_base_pay: solo.basePay,
    p_survivor_return_pay: solo.returnPay,
    p_survivor_duration_seconds: solo.durationSeconds,
    p_survivor_eta_minutes: solo.etaMinutes,
    ...survivorSnapshotArgs(survivor),
    ...payoutSnapshotArgs(config),
  };
}

async function setPayoutSettings(patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({
      rider_base_flat_upto_2_km: 20,
      rider_base_per_km_above_2: 12,
      return_pay_per_km: 3,
      ...patch,
    })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] update payout settings: ${error.message}`);
}

async function setBaselinePayoutSettings(): Promise<void> {
  await setPayoutSettings({
    return_pay_enabled: false,
    peak_pay_enabled: false,
    peak_pay_start: null,
    peak_pay_end: null,
    peak_pay_amount: 0,
  });
}

function rpcRow(data: unknown): Record<string, unknown> {
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as Record<string, unknown>[];
  return rows[0] ?? {};
}

describe('Survivor metrics RPC hardening against real DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    clearTripRouteCaches();
    clearBatchMatrixCaches();
    await setBaselinePayoutSettings().catch(() => undefined);

    if (createdOrderIds.length > 0) {
      const { data: orderBatchRows } = await supabaseAdmin
        .from('orders')
        .select('batch_id')
        .in('id', createdOrderIds);
      for (const row of orderBatchRows ?? []) {
        const batchId = (row as { batch_id: string | null }).batch_id;
        if (batchId && !createdBatchIds.includes(batchId)) createdBatchIds.push(batchId);
      }
      await supabaseAdmin
        .from('orders')
        .update({ batch_id: null, batch_index: null })
        .in('id', createdOrderIds);
    }
    if (createdBatchIds.length > 0) {
      await supabaseAdmin.from('batches').delete().in('id', createdBatchIds);
      createdBatchIds.length = 0;
    }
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
    await restoreBaseline?.();
  }, 60_000);

  it('refuses report_pickup_issue_v2 with stale_offer and no writes when pricing config or survivor fields drift', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const { rider, stop1Id, stop2Id, batchId } = await setupBatchedPair();

    const params = await buildReportParams(stop1Id, rider.id, stop2Id);
    const before = await readOrders([stop1Id, stop2Id]);

    await setPayoutSettings({ return_pay_per_km: 4 });
    const drift = await supabaseAdmin.rpc('report_pickup_issue_v2', params);
    expect(drift.error).toBeNull();
    expect(rpcRow(drift.data)).toMatchObject({ ok: false, reason: 'stale_offer' });

    expect(await readOrders([stop1Id, stop2Id])).toEqual(before);
    expect(await batchExists(batchId)).toBe(true);

    await setPayoutSettings({ return_pay_per_km: 3 });
    const freshParams = await buildReportParams(stop1Id, rider.id, stop2Id);
    await patchOrder(stop2Id, { distance_km: 4 });
    const afterMutation = await readOrders([stop1Id, stop2Id]);

    const fieldDrift = await supabaseAdmin.rpc('report_pickup_issue_v2', freshParams);
    expect(fieldDrift.error).toBeNull();
    expect(rpcRow(fieldDrift.data)).toMatchObject({ ok: false, reason: 'stale_offer' });

    expect(await readOrders([stop1Id, stop2Id])).toEqual(afterMutation);
    expect(await batchExists(batchId)).toBe(true);
  });

  it('refuses cancel_order_batch_cleanup_v2 with stale_offer and no writes when pricing config drifts', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const { stop1Id, stop2Id, batchId } = await setupBatchedPair();
    await patchOrder(stop1Id, { order_status: 'cancelled' });

    const params = await buildCancelParams(stop1Id, stop2Id);
    const before = await readOrders([stop1Id, stop2Id]);
    await setPayoutSettings({ return_pay_per_km: 5 });

    const drift = await supabaseAdmin.rpc('cancel_order_batch_cleanup_v2', params);
    expect(drift.error).toBeNull();
    expect(rpcRow(drift.data)).toMatchObject({ ok: false, reason: 'stale_offer' });

    expect(await readOrders([stop1Id, stop2Id])).toEqual(before);
    expect(await batchExists(batchId)).toBe(true);

    await setPayoutSettings({ return_pay_per_km: 3 });
    const freshParams = await buildCancelParams(stop1Id, stop2Id);
    await patchOrder(stop2Id, { eta_minutes: 31 });
    const afterMutation = await readOrders([stop1Id, stop2Id]);

    const fieldDrift = await supabaseAdmin.rpc('cancel_order_batch_cleanup_v2', freshParams);
    expect(fieldDrift.error).toBeNull();
    expect(rpcRow(fieldDrift.data)).toMatchObject({ ok: false, reason: 'stale_offer' });
    expect(await readOrders([stop1Id, stop2Id])).toEqual(afterMutation);
    expect(await batchExists(batchId)).toBe(true);
  });

  it('refuses malformed batches with more than two members on report and cancellation with no writes', async () => {
    const riders = await Promise.all([newRider(), newRider(), newRider()]);
    const rider = riders[0];
    const token = await mintRiderToken(rider);
    const r = resto();
    const orderIds: string[] = [];
    for (let index = 1; index <= 3; index += 1) {
      const id = await newOrder({
        distanceKm: index + 2,
        riderEarning: 50 + index,
        riderBasePay: 36 + index,
        riderReturnPay: index,
        riderPeakPay: 10,
        lat: r.lat + 0.004 * index,
        lng: r.lng,
      });
      // Distinct riders keep the fixture within the max-2-active-order cap;
      // the malformed-batch guard must refuse on member count before any
      // member-ownership checks.
      await assignHeld(id, riders[index - 1].id);
      orderIds.push(id);
    }
    const batchId = await createBatch(rider.id, orderIds);
    for (let index = 0; index < orderIds.length; index += 1) {
      await patchOrder(orderIds[index], { batch_id: batchId, batch_index: index + 1 });
    }
    const before = await readOrders(orderIds);

    const report = await reportPickupIssue(token, orderIds[0], rider.id);
    expect(report.success).toBe(false);
    expect(report.refresh).toBe(true);
    expect(report.error).toMatch(/trip state changed/i);
    expect(await readOrders(orderIds)).toEqual(before);
    expect(await batchExists(batchId)).toBe(true);

    await patchOrder(orderIds[0], { order_status: 'cancelled' });
    const cancelParams = await buildCancelParams(orderIds[0], orderIds[1]);
    const afterCancelMutation = await readOrders(orderIds);
    const cleanup = await supabaseAdmin.rpc('cancel_order_batch_cleanup_v2', cancelParams);
    expect(cleanup.error).toBeNull();
    expect(rpcRow(cleanup.data)).toMatchObject({ ok: false, reason: 'conflict' });
    expect(await readOrders(orderIds)).toEqual(afterCancelMutation);
    expect(await batchExists(batchId)).toBe(true);
  });

  it('refuses null or partial survivor metrics all-or-nothing on report and cancellation with no writes', async () => {
    const { rider, stop1Id, stop2Id, batchId } = await setupBatchedPair();
    const before = await readOrders([stop1Id, stop2Id]);
    const params = await buildReportParams(stop1Id, rider.id, stop2Id);

    const partial = await supabaseAdmin.rpc('report_pickup_issue_v2', {
      ...params,
      p_survivor_return_pay: null,
    });
    expect(partial.error).toBeNull();
    expect(rpcRow(partial.data)).toMatchObject({ ok: false, reason: 'invalid_payout' });
    expect(await readOrders([stop1Id, stop2Id])).toEqual(before);

    const allNull = await supabaseAdmin.rpc('report_pickup_issue_v2', {
      ...params,
      p_survivor_earning: null,
      p_survivor_base_pay: null,
      p_survivor_return_pay: null,
      p_survivor_duration_seconds: null,
      p_survivor_eta_minutes: null,
    });
    expect(allNull.error).toBeNull();
    expect(rpcRow(allNull.data)).toMatchObject({ ok: false, reason: 'invalid_payout' });
    expect(await readOrders([stop1Id, stop2Id])).toEqual(before);
    expect(await batchExists(batchId)).toBe(true);

    await patchOrder(stop1Id, { order_status: 'cancelled' });
    const cancelBefore = await readOrders([stop1Id, stop2Id]);
    const cancelParams = await buildCancelParams(stop1Id, stop2Id);
    const cancelPartial = await supabaseAdmin.rpc('cancel_order_batch_cleanup_v2', {
      ...cancelParams,
      p_survivor_base_pay: null,
    });
    expect(cancelPartial.error).toBeNull();
    expect(rpcRow(cancelPartial.data)).toMatchObject({ ok: false, reason: 'invalid_payout' });
    expect(await readOrders([stop1Id, stop2Id])).toEqual(cancelBefore);
    expect(await batchExists(batchId)).toBe(true);
  });
});
