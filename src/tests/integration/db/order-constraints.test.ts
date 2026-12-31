import { afterAll, describe, expect, it } from 'vitest';
import {
  createRider,
  deleteOrder,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  supabaseAnon,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-CONSTRAINTS-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];

const orderPayload = (overrides: Record<string, unknown> = {}) => ({
  customer_name: `${TAG}-C`,
  customer_phone: uniquePhone(),
  delivery_address: '21 Integration Test Street, Test City',
  items: [{ id: 'line-1', name: 'Dish', price: 100, quantity: 2 }],
  total_amount: 1,
  delivery_fee: 45,
  discount_amount: 0,
  tax_amount: 0,
  tax_rate: 0,
  payment_method: 'cod',
  payment_status: 'pending',
  order_status: 'confirmed',
  lat: 24.79,
  lng: 85.0,
  distance_km: 3,
  ...overrides,
});

const itemLines = [{ menu_item_id: null, price_at_order: 100, quantity: 2 }];

describe('DB order invariants (hosted project)', () => {
  afterAll(async () => {
    for (const orderId of createdOrderIds) {
      await deleteOrder(orderId);
    }
    for (const riderId of createdRiderIds) {
      await deleteRider(riderId);
    }
    for (const orderId of createdOrderIds) {
      const { count } = await supabaseAdmin
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('id', orderId);
      expect(count ?? 0).toBe(0);
    }
  });

  it('create_order_with_items recomputes a tampered client total from line items', async () => {
    const { data: orderId, error } = await supabaseAdmin.rpc('create_order_with_items', {
      p_order: orderPayload(),
      p_items: itemLines,
    });
    expect(error).toBeNull();
    expect(orderId).toBeTruthy();
    const id = orderId as string;
    createdOrderIds.push(id);

    const order = await getOrder(id);
    expect(Number(order.total_amount)).toBe(245);
  });

  it('rejects a display snapshot that disagrees with the item lines', async () => {
    const { data: orderId, error } = await supabaseAdmin.rpc('create_order_with_items', {
      p_order: orderPayload({ total_amount: 200, delivery_fee: 0 }),
      p_items: [{ menu_item_id: null, price_at_order: 150, quantity: 2 }],
    });
    if (orderId) createdOrderIds.push(orderId as string);
    expect(orderId).toBeNull();
    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/do not match/i);
  });

  it('rejects an unknown order status at the database CHECK constraint', async () => {
    const { data, error } = await supabaseAdmin
      .from('orders')
      .insert(orderPayload({ order_status: 'picked_up' }) as never)
      .select('id');
    if (data?.[0]) createdOrderIds.push(data[0].id as string);
    expect(error).not.toBeNull();
  });

  it('blocks cancelled -> delivered at the trigger level', async () => {
    const orderId = await seedOrder({
      customerName: `${TAG}-CANCELLED`,
      phone: uniquePhone(),
      orderStatus: 'cancelled',
    });
    createdOrderIds.push(orderId);

    const { error } = await supabaseAdmin
      .from('orders')
      .update({ order_status: 'delivered', delivered_at: new Date().toISOString() })
      .eq('id', orderId);

    expect(error).not.toBeNull();
    const blob = `${error?.message ?? ''} ${error?.details ?? ''} ${error?.hint ?? ''}`;
    expect(blob).toMatch(/cannot be marked delivered/i);
    expect((await getOrder(orderId)).order_status).toBe('cancelled');
  });

  it('never exposes pickup OTP rows or values through anon reads', async () => {
    const orderId = await seedOrder({
      customerName: `${TAG}-PICKUP`,
      phone: uniquePhone(),
      orderStatus: 'ready',
    });
    createdOrderIds.push(orderId);
    const secretCode = '482913';
    const { error: insertError } = await supabaseAdmin.from('order_pickup_otps').insert({
      order_id: orderId,
      otp_code: secretCode,
      attempts: 0,
      expires_at: new Date(Date.now() + 180_000).toISOString(),
    });
    expect(insertError).toBeNull();

    const anon = await supabaseAnon.from('order_pickup_otps').select('order_id, otp_code');
    expect(anon.error !== null || (anon.data ?? []).length === 0).toBe(true);

    const { data: orderRow } = await supabaseAdmin
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();
    const row = orderRow as Record<string, unknown>;
    expect(Object.values(row).some((value) => value === secretCode)).toBe(false);
  });

  it('rejects out_for_delivery without pickup proof at the DB constraint', async () => {
    const rider = await createRider({
      name: `${TAG}-PROOF-RIDER-${uniqueSuffix()}`,
      phone: uniquePhone('80'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);
    const restaurantId = await resolveRestaurantId();

    const { data, error } = await supabaseAdmin
      .from('orders')
      .insert(
        orderPayload({
          restaurant_id: restaurantId,
          rider_id: rider.id,
          order_status: 'out_for_delivery',
        }) as never
      )
      .select('id');
    if (data?.[0]) createdOrderIds.push(data[0].id as string);

    expect(error).not.toBeNull();
    const blob = `${error?.message ?? ''} ${error?.details ?? ''} ${error?.hint ?? ''}`;
    expect(blob).toMatch(/orders_out_for_delivery_requires_proof|check constraint/i);
  });

  it('accepts out_for_delivery when pickup proof is recorded', async () => {
    const rider = await createRider({
      name: `${TAG}-PROOF-RIDER-${uniqueSuffix()}`,
      phone: uniquePhone('80'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);
    const restaurantId = await resolveRestaurantId();

    const { data, error } = await supabaseAdmin
      .from('orders')
      .insert(
        orderPayload({
          restaurant_id: restaurantId,
          rider_id: rider.id,
          order_status: 'out_for_delivery',
          pickup_otp_verified_at: new Date().toISOString(),
        }) as never
      )
      .select('id');

    expect(error).toBeNull();
    expect(data?.[0]?.id).toBeTruthy();
    if (data?.[0]) createdOrderIds.push(data[0].id as string);
  });

  it('deliver_order credits the rider exactly once on repeated calls', async () => {
    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone(),
      isOnline: true,
      currentLocation: { lat: 24.79, lng: 85.0 },
    });
    createdRiderIds.push(rider.id);
    const before = await supabaseAdmin
      .from('riders')
      .select('total_deliveries, total_earnings')
      .eq('id', rider.id)
      .single();
    const baseDeliveries = Number(before.data?.total_deliveries ?? 0);
    const baseEarnings = Number(before.data?.total_earnings ?? 0);

    const orderId = await seedOrder({
      customerName: `${TAG}-DELIVER`,
      phone: uniquePhone(),
      orderStatus: 'out_for_delivery',
      riderId: rider.id,
      lat: 24.79,
      lng: 85.0,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(orderId);

    const first = await supabaseAdmin.rpc('deliver_order', {
      p_order_id: orderId,
      p_rider_id: rider.id,
      p_rider_earning: 30,
    });
    expect(first.error).toBeNull();

    const second = await supabaseAdmin.rpc('deliver_order', {
      p_order_id: orderId,
      p_rider_id: rider.id,
      p_rider_earning: 30,
    });
    expect(second.error).not.toBeNull();

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('delivered');
    expect(Number(order.rider_earning)).toBe(30);

    const after = await supabaseAdmin
      .from('riders')
      .select('total_deliveries, total_earnings')
      .eq('id', rider.id)
      .single();
    expect(Number(after.data?.total_deliveries)).toBe(baseDeliveries + 1);
    expect(Number(after.data?.total_earnings)).toBe(baseEarnings + 30);
  });
});
