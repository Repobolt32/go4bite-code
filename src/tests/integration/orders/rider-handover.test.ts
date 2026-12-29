import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildDeliveryCode, hashDeliveryCode } from '@/lib/deliveryCode';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import {
  markOrderAsDeliveredRider,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { mintRiderToken } from '../support/auth';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedBatch,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-HANDOVER-${uniqueSuffix()}`;
const DELIVERY_LAT = 24.81;
const DELIVERY_LNG = 85.01;
const PICKUP_CODE = '4821';
const RIDER_EARNING = 30;

const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function newRider(location: { lat: number; lng: number } | null) {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('80'),
    isOnline: true,
    currentLocation: location,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newReadyOrder(riderId: string, overrides: Partial<SeedOrderInput> = {}) {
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
  return { id, phone };
}

async function seedPickupCode(orderId: string): Promise<void> {
  const restaurantId = await resolveRestaurantId();
  const { error } = await supabaseAdmin.from('order_pickup_codes').insert({
    order_id: orderId,
    restaurant_id: restaurantId,
    code_hash: hashPickupOtp(PICKUP_CODE, orderId),
    code_enc: encryptPickupOtp(PICKUP_CODE),
  });
  if (error) throw new Error(`[integration] seed pickup code: ${error.message}`);
}

async function attachDeliveryCode(orderId: string): Promise<string> {
  const bundle = buildDeliveryCode(orderId);
  const { error } = await supabaseAdmin
    .from('orders')
    .update({
      delivery_code_required: true,
      delivery_code_hash: bundle.hash,
      delivery_code_encrypted: bundle.encrypted,
      route_polyline: 'integration-test-polyline',
    })
    .eq('id', orderId);
  if (error) throw new Error(`[integration] attach delivery code: ${error.message}`);
  return bundle.code;
}

async function riderTotals(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_deliveries, total_earnings')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`[integration] rider totals: ${error?.message ?? 'no row'}`);
  return {
    deliveries: Number(data.total_deliveries ?? 0),
    earnings: Number(data.total_earnings ?? 0),
  };
}

describe('rider pickup + delivery handover proof (real actions, RPCs and DB)', () => {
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
  });

  it('verifies pickup code, rejects a wrong delivery code, delivers with the right code, and credits exactly once', async () => {
    const rider = await newRider({ lat: DELIVERY_LAT, lng: DELIVERY_LNG });
    const token = await mintRiderToken(rider);
    const { id } = await newReadyOrder(rider.id);
    await seedPickupCode(id);
    const deliveryCode = await attachDeliveryCode(id);
    expect(deliveryCode).toMatch(/^\d{4}$/);

    const wrongPickup = await verifyRiderPickupCode(token, id, rider.id, '0000');
    expect(wrongPickup.success).toBe(false);
    expect((await getOrder(id)).order_status).toBe('ready');

    const pickup = await verifyRiderPickupCode(token, id, rider.id, PICKUP_CODE);
    expect(pickup.success, pickup.success ? '' : pickup.error).toBe(true);
    if (pickup.success) {
      expect(pickup.data?.orderIds).toEqual([id]);
    }

    const dispatched = await getOrder(id);
    expect(dispatched.order_status).toBe('out_for_delivery');
    expect(dispatched.pickup_otp_verified_at).toBeTruthy();
    const { data: pickupRow } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('closed_at, closed_reason, closed_by')
      .eq('order_id', id)
      .single();
    expect(pickupRow?.closed_at).toBeTruthy();
    expect(pickupRow?.closed_reason).toBe('dispatched');
    expect(pickupRow?.closed_by).toBe('rider');

    const wrongDeliveryCode = deliveryCode === '0000' ? '1111' : '0000';
    const badDelivery = await markOrderAsDeliveredRider(token, id, rider.id, wrongDeliveryCode);
    expect(badDelivery.success).toBe(false);
    if (!badDelivery.success) expect(badDelivery.error).toMatch(/Incorrect delivery code/i);
    expect((await getOrder(id)).order_status).toBe('out_for_delivery');

    const before = await riderTotals(rider.id);
    const delivered = await markOrderAsDeliveredRider(token, id, rider.id, deliveryCode);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);

    const afterOrder = await getOrder(id);
    expect(afterOrder.order_status).toBe('delivered');
    expect(afterOrder.delivered_at).toBeTruthy();
    expect(Number(afterOrder.rider_earning)).toBe(RIDER_EARNING);
    expect(afterOrder.payment_status).toBe('paid');
    expect(afterOrder.delivery_code_verified_at).toBeTruthy();
    expect(
      afterOrder.razorpay_payment_id === null ||
        afterOrder.razorpay_payment_id === undefined ||
        afterOrder.razorpay_payment_id === ''
    ).toBe(true);

    const after = await riderTotals(rider.id);
    expect(after.deliveries).toBe(before.deliveries + 1);
    expect(after.earnings).toBe(before.earnings + RIDER_EARNING);

    const replay = await markOrderAsDeliveredRider(token, id, rider.id, deliveryCode);
    expect(replay.success).toBe(true);
    const afterReplay = await riderTotals(rider.id);
    expect(afterReplay.deliveries).toBe(after.deliveries);
    expect(afterReplay.earnings).toBe(after.earnings);
  });

  it('fails closed on missing proof: stale GPS, far GPS, missing delivery code, and wrong rider', async () => {
    const rider = await newRider({ lat: DELIVERY_LAT, lng: DELIVERY_LNG });
    const otherRider = await newRider({ lat: DELIVERY_LAT, lng: DELIVERY_LNG });
    const token = await mintRiderToken(rider);
    const otherToken = await mintRiderToken(otherRider);

    const phone = uniquePhone('78');
    phones.push(phone);
    const id = await seedOrder({
      customerName: `${TAG}-PROOF`,
      phone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: RIDER_EARNING,
      distanceKm: 3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(id);
    const deliveryCode = await attachDeliveryCode(id);

    const notMine = await markOrderAsDeliveredRider(otherToken, id, otherRider.id, deliveryCode);
    expect(notMine.success).toBe(false);
    if (!notMine.success) expect(notMine.error).toBe('Not your order');

    const stale = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await supabaseAdmin
      .from('riders')
      .update({
        current_location: { lat: DELIVERY_LAT, lng: DELIVERY_LNG },
        location_updated_at: stale,
      })
      .eq('id', rider.id);
    const staleResult = await markOrderAsDeliveredRider(token, id, rider.id, deliveryCode);
    expect(staleResult.success).toBe(false);
    if (!staleResult.success) {
      expect(staleResult.error).toBe('Delivery proof missing: rider location unavailable');
    }

    await supabaseAdmin
      .from('riders')
      .update({
        current_location: { lat: 24.95, lng: 85.2 },
        location_updated_at: new Date().toISOString(),
      })
      .eq('id', rider.id);
    const farResult = await markOrderAsDeliveredRider(token, id, rider.id, deliveryCode);
    expect(farResult.success).toBe(false);
    if (!farResult.success) expect(farResult.error).toBe('You are not at the delivery address');

    await supabaseAdmin
      .from('riders')
      .update({
        current_location: { lat: DELIVERY_LAT, lng: DELIVERY_LNG },
        location_updated_at: new Date().toISOString(),
      })
      .eq('id', rider.id);

    const missingCode = await markOrderAsDeliveredRider(token, id, rider.id);
    expect(missingCode.success).toBe(false);
    if (!missingCode.success) expect(missingCode.error).toMatch(/Enter the 4-digit delivery code/);

    // Wrong hash fails at the DB RPC and does not mark the order delivered.
    const wrongCode = deliveryCode === '0000' ? '1111' : '0000';
    const wrongHash = hashDeliveryCode(wrongCode, id);
    expect(wrongHash).not.toBe(hashDeliveryCode(deliveryCode, id));
    const wrongResult = await markOrderAsDeliveredRider(token, id, rider.id, wrongCode);
    expect(wrongResult.success).toBe(false);
    if (!wrongResult.success) expect(wrongResult.error).toMatch(/Incorrect delivery code/);
    expect((await getOrder(id)).order_status).toBe('out_for_delivery');

    const delivered = await markOrderAsDeliveredRider(token, id, rider.id, deliveryCode);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    expect((await getOrder(id)).order_status).toBe('delivered');
  });

  it('refuses stop-2 delivery when duplicate stop-1 rows share the batch index', async () => {
    const rider = await newRider({ lat: DELIVERY_LAT, lng: DELIVERY_LNG });
    const token = await mintRiderToken(rider);
    const stop1 = await newReadyOrder(rider.id, {
      orderStatus: 'out_for_delivery',
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    const stop2 = await newReadyOrder(rider.id, {
      orderStatus: 'out_for_delivery',
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    const duplicateStop1 = await newReadyOrder(rider.id, {
      orderStatus: 'delivered',
      deliveredAt: new Date().toISOString(),
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    const batchId = await seedBatch({
      orderAId: stop1.id,
      orderBId: stop2.id,
      riderId: rider.id,
      riderPhone: rider.phone,
      earningA: RIDER_EARNING,
      earningB: RIDER_EARNING,
    });
    const { error: duplicateError } = await supabaseAdmin
      .from('orders')
      .update({ batch_id: batchId, batch_index: 1 })
      .eq('id', duplicateStop1.id);
    if (duplicateError) {
      throw new Error(`[integration] attach duplicate stop 1: ${duplicateError.message}`);
    }

    const stop1Rows = await supabaseAdmin
      .from('orders')
      .select('id')
      .eq('batch_id', batchId)
      .eq('batch_index', 1);
    expect(stop1Rows.error).toBeNull();
    expect(stop1Rows.data ?? []).toHaveLength(2);

    const result = await markOrderAsDeliveredRider(token, stop2.id, rider.id);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/could not verify batch delivery order/i);
    }
    const after = await getOrder(stop2.id);
    expect(after.order_status).toBe('out_for_delivery');
    expect(after.delivered_at).toBeNull();
  });
});
