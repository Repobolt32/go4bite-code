import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { fetchActiveOrders } from '@/lib/riderDashboardRead';
import { verifyRiderPickupCode } from '@/app/actions/riderActions.server';
import { dispatchOrder } from '@/app/actions/ownerActions';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-PER-PARCEL-${uniqueSuffix()}`;
const DELIVERY_LAT = 24.81;
const DELIVERY_LNG = 85.01;
const RIDER_EARNING = 30;
const ORDER1_CODE = '4821';
const ORDER2_CODE = '7392';

const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newRider() {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('80'),
    isOnline: true,
    currentLocation: { lat: DELIVERY_LAT, lng: DELIVERY_LNG },
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(riderId: string, overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('79');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    riderId,
    riderEarning: RIDER_EARNING,
    distanceKm: 3,
    durationSeconds: 900,
    lat: DELIVERY_LAT,
    lng: DELIVERY_LNG,
    ...overrides,
  });
  createdOrderIds.push(id);
  const { error } = await supabaseAdmin
    .from('orders')
    .update({ route_polyline: 'integration-test-polyline' })
    .eq('id', id);
  if (error) throw new Error(`[integration] seed route polyline: ${error.message}`);
  return id;
}

async function seedPickupCode(orderId: string, code: string): Promise<void> {
  const restaurantId = await resolveRestaurantId();
  const { error } = await supabaseAdmin.from('order_pickup_codes').insert({
    order_id: orderId,
    restaurant_id: restaurantId,
    code_hash: hashPickupOtp(code, orderId),
    code_enc: encryptPickupOtp(code),
  });
  if (error) throw new Error(`[integration] seed pickup code: ${error.message}`);
}

interface PickupCodeRow {
  closed_at: string | null;
  closed_reason: string | null;
  closed_by: string | null;
  attempts: number;
  locked_until: string | null;
}

async function getPickupCode(orderId: string): Promise<PickupCodeRow> {
  const { data, error } = await supabaseAdmin
    .from('order_pickup_codes')
    .select('closed_at, closed_reason, closed_by, attempts, locked_until')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error || !data) {
    throw new Error(`[integration] read pickup code ${orderId}: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as PickupCodeRow;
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

async function attachToBatch(orderId: string, batchId: string, batchIndex: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('orders')
    .update({ batch_id: batchId, batch_index: batchIndex })
    .eq('id', orderId);
  if (error) throw new Error(`[integration] attach order to batch: ${error.message}`);
}

async function newBatchedPair(
  riderId: string,
  statuses: [string, string] = ['ready', 'ready'],
) {
  const order1 = await newOrder(riderId, { orderStatus: statuses[0] });
  const order2 = await newOrder(riderId, { orderStatus: statuses[1] });
  const batchId = await createBatch(riderId, [order1, order2]);
  await attachToBatch(order1, batchId, 1);
  await attachToBatch(order2, batchId, 2);
  await seedPickupCode(order1, ORDER1_CODE);
  await seedPickupCode(order2, ORDER2_CODE);
  return { order1, order2, batchId };
}

describe('per-parcel pickup verification and owner dispatch against real DB', () => {
  afterEach(async () => {
    integrationRequest.reset();
    if (createdOrderIds.length > 0) {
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

  it('collects stop 1, survives refresh/disconnect, then collects stop 2 without touching its sibling code or state', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { order1, order2 } = await newBatchedPair(rider.id);

    // Wrong code on stop 1 is a retryable failure and changes no order state.
    const wrong = await verifyRiderPickupCode(token, order1, rider.id, ORDER2_CODE);
    expect(wrong.success).toBe(false);
    if (!wrong.success) expect(wrong.error).toMatch(/Incorrect pickup code/i);
    expect((await getOrder(order1)).order_status).toBe('ready');
    expect((await getOrder(order1)).pickup_otp_verified_at).toBeNull();
    expect((await getOrder(order1)).rider_started_at).toBeNull();
    expect((await getPickupCode(order1)).attempts).toBe(1);
    expect((await getPickupCode(order1)).closed_at).toBeNull();
    expect((await getPickupCode(order2)).attempts).toBe(0);
    expect((await getOrder(order2)).order_status).toBe('ready');

    // Verify only stop 1's code.
    const first = await verifyRiderPickupCode(token, order1, rider.id, ORDER1_CODE);
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (first.success) expect(first.data?.orderIds).toEqual([order1]);

    const afterFirst1 = await getOrder(order1);
    const afterFirst2 = await getOrder(order2);
    expect(afterFirst1.order_status).toBe('out_for_delivery');
    expect(afterFirst1.pickup_otp_verified_at).toBeTruthy();
    expect(afterFirst1.rider_started_at).toBeTruthy();
    expect(afterFirst1.manual_dispatch).toBe(false);
    expect(afterFirst2.order_status).toBe('ready');
    expect(afterFirst2.pickup_otp_verified_at).toBeNull();
    expect(afterFirst2.rider_started_at).toBeNull();

    const code1AfterFirst = await getPickupCode(order1);
    const code2AfterFirst = await getPickupCode(order2);
    expect(code1AfterFirst.closed_at).toBeTruthy();
    expect(code1AfterFirst.closed_reason).toBe('dispatched');
    expect(code1AfterFirst.closed_by).toBe('rider');
    expect(code2AfterFirst.closed_at).toBeNull();
    expect(code2AfterFirst.attempts).toBe(0);

    const firstStartedAt = afterFirst1.rider_started_at!;
    const firstVerifiedAt = afterFirst1.pickup_otp_verified_at!;
    const code1ClosedAt = code1AfterFirst.closed_at!;

    // Refresh / disconnect between verifications: the dashboard read restores authoritative state.
    const refreshed = await fetchActiveOrders(rider.id);
    const refreshedById = new Map(refreshed.map((row) => [String(row.id), String(row.order_status)]));
    expect(refreshedById.get(order1)).toBe('out_for_delivery');
    expect(refreshedById.get(order2)).toBe('ready');

    // Verify stop 2 independently; it must not require or re-dispatch stop 1.
    const second = await verifyRiderPickupCode(token, order2, rider.id, ORDER2_CODE);
    expect(second.success, second.success ? '' : second.error).toBe(true);
    if (second.success) expect(second.data?.orderIds).toEqual([order2]);

    const afterSecond1 = await getOrder(order1);
    const afterSecond2 = await getOrder(order2);
    expect(afterSecond2.order_status).toBe('out_for_delivery');
    expect(afterSecond2.pickup_otp_verified_at).toBeTruthy();
    expect(afterSecond2.rider_started_at).toBe(firstStartedAt);
    expect(afterSecond1.rider_started_at).toBe(firstStartedAt);
    expect(afterSecond1.pickup_otp_verified_at).toBe(firstVerifiedAt);
    expect(afterSecond1.order_status).toBe('out_for_delivery');

    const code1AfterSecond = await getPickupCode(order1);
    const code2AfterSecond = await getPickupCode(order2);
    expect(code1AfterSecond.closed_at).toBe(code1ClosedAt);
    expect(code2AfterSecond.closed_at).toBeTruthy();
    expect(code2AfterSecond.closed_reason).toBe('dispatched');
    expect(code2AfterSecond.closed_by).toBe('rider');

    // Repeat verification is idempotent at both the action and RPC layers.
    const secondClosedAt = code2AfterSecond.closed_at!;
    const replay = await verifyRiderPickupCode(token, order2, rider.id, ORDER2_CODE);
    expect(replay.success).toBe(true);
    if (replay.success) {
      expect(replay.data?.orderIds).toEqual([order2]);
      expect((replay.data as { alreadyDispatched?: boolean } | undefined)?.alreadyDispatched).toBe(true);
    }
    expect((await getOrder(order1)).order_status).toBe('out_for_delivery');
    expect((await getOrder(order2)).rider_started_at).toBe(firstStartedAt);
    expect((await getPickupCode(order2)).closed_at).toBe(secondClosedAt);

    const { data: replayRpc, error: replayRpcError } = await supabaseAdmin.rpc(
      'verify_order_pickup_code',
      { p_order_id: order2, p_rider_id: rider.id },
    );
    expect(replayRpcError).toBeNull();
    expect(replayRpc).toEqual([
      { order_id: order2, dispatched: true, reason: 'already_collected' },
    ]);
    expect((await getPickupCode(order2)).closed_at).toBe(secondClosedAt);
  });

  it('allows collecting stop 2 before stop 1 and preserves the first pickup-started timestamp', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { order1, order2 } = await newBatchedPair(rider.id);

    const secondFirst = await verifyRiderPickupCode(token, order2, rider.id, ORDER2_CODE);
    expect(secondFirst.success, secondFirst.success ? '' : secondFirst.error).toBe(true);
    if (secondFirst.success) expect(secondFirst.data?.orderIds).toEqual([order2]);

    const afterOrder2 = await getOrder(order2);
    expect(afterOrder2.order_status).toBe('out_for_delivery');
    expect(afterOrder2.rider_started_at).toBeTruthy();
    expect((await getOrder(order1)).order_status).toBe('ready');
    expect((await getOrder(order1)).pickup_otp_verified_at).toBeNull();
    expect((await getPickupCode(order2)).closed_at).toBeTruthy();
    expect((await getPickupCode(order1)).closed_at).toBeNull();

    const startedAt = afterOrder2.rider_started_at!;

    const wrongStop1 = await verifyRiderPickupCode(token, order1, rider.id, ORDER2_CODE);
    expect(wrongStop1.success).toBe(false);
    expect((await getOrder(order1)).order_status).toBe('ready');
    expect((await getOrder(order2)).order_status).toBe('out_for_delivery');

    const firstAfterSecond = await verifyRiderPickupCode(token, order1, rider.id, ORDER1_CODE);
    expect(firstAfterSecond.success, firstAfterSecond.success ? '' : firstAfterSecond.error).toBe(true);
    if (firstAfterSecond.success) expect(firstAfterSecond.data?.orderIds).toEqual([order1]);

    const finalOrder1 = await getOrder(order1);
    const finalOrder2 = await getOrder(order2);
    expect(finalOrder1.order_status).toBe('out_for_delivery');
    expect(finalOrder2.order_status).toBe('out_for_delivery');
    expect(finalOrder1.rider_started_at).toBe(startedAt);
    expect(finalOrder2.rider_started_at).toBe(startedAt);
    expect((await getPickupCode(order1)).closed_at).toBeTruthy();
    expect((await getPickupCode(order1)).closed_by).toBe('rider');
    expect((await getPickupCode(order2)).closed_by).toBe('rider');
  });

  it('owner dispatch dispatches only the selected ready parcel, closes only its code, and preserves earliest pickup start', async () => {
    await signInAdmin();
    const rider = await newRider();
    const { order1, order2 } = await newBatchedPair(rider.id);

    const firstDispatch = await dispatchOrder(order1);
    expect(firstDispatch.success, firstDispatch.success ? '' : firstDispatch.error).toBe(true);
    expect(firstDispatch.dispatchedVia).toBe('rider');

    const afterFirst1 = await getOrder(order1);
    const afterFirst2 = await getOrder(order2);
    expect(afterFirst1.order_status).toBe('out_for_delivery');
    expect(afterFirst1.pickup_otp_verified_at).toBeTruthy();
    expect(afterFirst1.rider_started_at).toBeTruthy();
    expect(afterFirst1.manual_dispatch).toBe(true);
    expect(afterFirst2.order_status).toBe('ready');
    expect(afterFirst2.pickup_otp_verified_at).toBeNull();
    expect(afterFirst2.rider_started_at).toBeNull();

    const code1AfterFirst = await getPickupCode(order1);
    const code2AfterFirst = await getPickupCode(order2);
    expect(code1AfterFirst.closed_at).toBeTruthy();
    expect(code1AfterFirst.closed_reason).toBe('dispatched');
    expect(code1AfterFirst.closed_by).toBe('owner');
    expect(code2AfterFirst.closed_at).toBeNull();

    const startedAt = afterFirst1.rider_started_at!;
    const verifiedAt = afterFirst1.pickup_otp_verified_at!;
    const code1ClosedAt = code1AfterFirst.closed_at!;

    const secondDispatch = await dispatchOrder(order2);
    expect(secondDispatch.success, secondDispatch.success ? '' : secondDispatch.error).toBe(true);

    const afterSecond1 = await getOrder(order1);
    const afterSecond2 = await getOrder(order2);
    expect(afterSecond2.order_status).toBe('out_for_delivery');
    expect(afterSecond2.pickup_otp_verified_at).toBeTruthy();
    expect(afterSecond2.manual_dispatch).toBe(true);
    expect(afterSecond2.rider_started_at).toBe(startedAt);
    expect(afterSecond1.rider_started_at).toBe(startedAt);
    expect(afterSecond1.pickup_otp_verified_at).toBe(verifiedAt);

    const code1AfterSecond = await getPickupCode(order1);
    const code2AfterSecond = await getPickupCode(order2);
    expect(code1AfterSecond.closed_at).toBe(code1ClosedAt);
    expect(code2AfterSecond.closed_at).toBeTruthy();
    expect(code2AfterSecond.closed_reason).toBe('dispatched');
    expect(code2AfterSecond.closed_by).toBe('owner');

    // Repeat action refuses because the selected parcel is no longer ready, changing nothing.
    const secondCodeClosedAt = code2AfterSecond.closed_at!;
    const replayAction = await dispatchOrder(order1);
    expect(replayAction.success).toBe(false);
    expect(replayAction.error).toBe('Can only dispatch ready orders');
    expect((await getOrder(order1)).pickup_otp_verified_at).toBe(verifiedAt);
    expect((await getPickupCode(order1)).closed_at).toBe(code1ClosedAt);
    expect((await getPickupCode(order2)).closed_at).toBe(secondCodeClosedAt);

    // Repeat RPC is idempotent and writes nothing.
    const { data: replayRpc, error: replayRpcError } = await supabaseAdmin.rpc(
      'dispatch_order_pickup',
      { p_order_id: order1, p_dispatched_by: 'owner' },
    );
    expect(replayRpcError).toBeNull();
    expect(replayRpc).toEqual([
      { order_id: order1, dispatched: true, reason: 'already_collected' },
    ]);
    expect((await getOrder(order1)).pickup_otp_verified_at).toBe(verifiedAt);
    expect((await getPickupCode(order1)).closed_at).toBe(code1ClosedAt);
  });

  it('owner dispatch succeeds for stale batch metadata with no sibling', async () => {
    await signInAdmin();
    const rider = await newRider();
    const orderId = await newOrder(rider.id, { orderStatus: 'ready' });
    const batchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(orderId, batchId, 1);
    await seedPickupCode(orderId, ORDER1_CODE);

    const result = await dispatchOrder(orderId);
    expect(result.success, result.success ? '' : result.error).toBe(true);
    expect(result.dispatchedVia).toBe('rider');

    const row = await getOrder(orderId);
    expect(row.order_status).toBe('out_for_delivery');
    expect(row.pickup_otp_verified_at).toBeTruthy();
    expect(row.rider_started_at).toBeTruthy();
    expect(row.manual_dispatch).toBe(true);
    const codeRow = await getPickupCode(orderId);
    expect(codeRow.closed_at).toBeTruthy();
    expect(codeRow.closed_by).toBe('owner');
  });

  it('owner dispatch succeeds when the batched sibling is stale/not ready and leaves the sibling untouched', async () => {
    await signInAdmin();
    const rider = await newRider();
    const { order1, order2 } = await newBatchedPair(rider.id, ['ready', 'preparing']);

    const siblingBefore = await getOrder(order2);
    const siblingCodeBefore = await getPickupCode(order2);

    const result = await dispatchOrder(order1);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const selected = await getOrder(order1);
    expect(selected.order_status).toBe('out_for_delivery');
    expect(selected.pickup_otp_verified_at).toBeTruthy();
    expect(selected.rider_started_at).toBeTruthy();

    const siblingAfter = await getOrder(order2);
    const siblingCodeAfter = await getPickupCode(order2);
    expect(siblingAfter.order_status).toBe('preparing');
    expect(siblingAfter.pickup_otp_verified_at).toBe(siblingBefore.pickup_otp_verified_at);
    expect(siblingAfter.rider_started_at).toBe(siblingBefore.rider_started_at);
    expect(siblingCodeAfter.closed_at).toBe(siblingCodeBefore.closed_at);
    expect(siblingCodeAfter.closed_at).toBeNull();
  });

  it('owner dispatch succeeds when the batched sibling is cancelled and leaves it untouched', async () => {
    await signInAdmin();
    const rider = await newRider();
    const { order1, order2 } = await newBatchedPair(rider.id, ['ready', 'cancelled']);

    const result = await dispatchOrder(order1);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const selected = await getOrder(order1);
    expect(selected.order_status).toBe('out_for_delivery');
    const sibling = await getOrder(order2);
    expect(sibling.order_status).toBe('cancelled');
    expect(sibling.pickup_otp_verified_at).toBeNull();
    expect((await getPickupCode(order2)).closed_at).toBeNull();
  });
});
