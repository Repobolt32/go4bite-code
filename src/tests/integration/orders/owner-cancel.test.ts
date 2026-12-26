import { afterEach, describe, expect, it, vi } from 'vitest';

const razorpayMocks = vi.hoisted(() => ({
  getRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: razorpayMocks.getRazorpayClient,
}));

import { cancelOrderByOwner } from '@/app/actions/ownerOrderCancelActions';
import { getWeeklyRiderPayouts } from '@/app/actions/ownerActions';
import { ORDER_NOT_RELEASED_ERROR } from '@/lib/cancellation';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { mintAdminToken } from '../support/auth';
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

const TAG = `IT-OWNER-CANCEL-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('78');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'preparing',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    distanceKm: 3,
    durationSeconds: 900,
    lat: 24.81,
    lng: 85.01,
    createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    paidAt: null,
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function seedPickupCode(orderId: string): Promise<void> {
  const restaurantId = await resolveRestaurantId();
  const { error } = await supabaseAdmin.from('order_pickup_codes').insert({
    order_id: orderId,
    restaurant_id: restaurantId,
    code_hash: hashPickupOtp('4821', orderId),
    code_enc: encryptPickupOtp('4821'),
  });
  if (error) throw new Error(`[integration] seed pickup code: ${error.message}`);
}

interface RazorpayStub {
  payments: {
    fetch: ReturnType<typeof vi.fn>;
    refund: ReturnType<typeof vi.fn>;
  };
}

function stubRazorpay(options: {
  payment?: { amount: number; amount_refunded?: number; fee?: number };
  refund?: { id: string; status: string; amount?: number };
}): RazorpayStub {
  const payment = options.payment ?? { amount: 24000, amount_refunded: 0, fee: 0 };
  const stub: RazorpayStub = {
    payments: {
      fetch: vi.fn(async () => payment),
      refund: vi.fn(async () => options.refund ?? { id: 'rfnd_owner', status: 'processed', amount: 24000 }),
    },
  };
  razorpayMocks.getRazorpayClient.mockResolvedValue(stub as never);
  return stub;
}

afterEach(async () => {
  integrationRequest.reset();
  razorpayMocks.getRazorpayClient.mockReset();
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

describe('cancelOrderByOwner against the real DB', () => {
  it('enforces auth, id/reason validation, release window, and disallowed statuses without mutating orders', async () => {
    const insideWindowId = await newOrder({
      orderStatus: 'confirmed',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      paidAt: new Date().toISOString(),
      razorpayPaymentId: `pay_TEST_${uniqueSuffix()}`,
      razorpayOrderId: `order_TEST_${uniqueSuffix()}`,
    });

    integrationRequest.reset();
    const unauth = await cancelOrderByOwner(insideWindowId, 'Out of stock');
    expect(unauth).toEqual({ success: false, error: 'Unauthorized' });
    expect((await getOrder(insideWindowId)).order_status).toBe('confirmed');

    await signInAdmin();
    expect(await cancelOrderByOwner('not-a-uuid', 'Out of stock')).toEqual({
      success: false,
      error: 'Invalid order ID',
    });
    const shortReason = await cancelOrderByOwner(insideWindowId, '  ab  ');
    expect(shortReason.success).toBe(false);
    if (!shortReason.success) expect(shortReason.error).toMatch(/at least 3 characters/i);

    const insideWindow = await cancelOrderByOwner(insideWindowId, 'Out of stock');
    expect(insideWindow).toEqual({ success: false, error: ORDER_NOT_RELEASED_ERROR });
    const untouched = await getOrder(insideWindowId);
    expect(untouched.order_status).toBe('confirmed');
    expect(untouched.cancelled_by).toBeNull();

    const dispatchedId = await newOrder({
      orderStatus: 'out_for_delivery',
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    const dispatched = await cancelOrderByOwner(dispatchedId, 'Out of stock');
    expect(dispatched.success).toBe(false);
    expect((await getOrder(dispatchedId)).order_status).toBe('out_for_delivery');
  });

  it('fully refunds a released online paid order through Razorpay and closes its pickup code', async () => {
    const released = new Date(Date.now() - 10 * 60_000).toISOString();
    const orderId = await newOrder({
      orderStatus: 'ready',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      createdAt: released,
      paidAt: released,
      totalAmount: 240,
      deliveryFee: 40,
      razorpayPaymentId: `pay_TEST_${uniqueSuffix()}`,
      razorpayOrderId: `order_TEST_${uniqueSuffix()}`,
    });
    await seedPickupCode(orderId);
    const provider = stubRazorpay({
      payment: { amount: 24000, amount_refunded: 0, fee: 0 },
      refund: { id: 'rfnd_owner_cancel', status: 'processed', amount: 24000 },
    });
    await signInAdmin();

    const result = await cancelOrderByOwner(orderId, 'Kitchen closed');
    expect(result.success, result.success ? '' : result.error).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual({
      id: orderId,
      order_status: 'cancelled',
      cancelled_by: 'owner',
      cancellation_stage: 1,
      cancellation_refund_amount: 240,
    });

    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(provider.payments.refund.mock.calls[0][1]).toMatchObject({ amount: 24000 });

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancelled_by).toBe('owner');
    expect(order.cancel_reason).toBe('Kitchen closed');
    expect(order.delivered_at).toBeNull();
    expect(order.cancellation_stage).toBe(1);
    expect(Number(order.cancellation_refund_amount)).toBe(240);
    expect(order.payment_status).toBe('refunded');
    expect(order.refund_status).toBe('refunded');
    expect(Number(order.refunded_amount)).toBe(240);

    let pickupRow: {
      closed_at: string | null;
      closed_reason: string | null;
      closed_by: string | null;
    } | null = null;
    await vi.waitFor(async () => {
      const { data } = await supabaseAdmin
        .from('order_pickup_codes')
        .select('closed_at, closed_reason, closed_by')
        .eq('order_id', orderId)
        .single();
      pickupRow = data as typeof pickupRow;
      expect(pickupRow?.closed_at).toBeTruthy();
    });
    expect(pickupRow?.closed_reason).toBe('cancelled');
    expect(pickupRow?.closed_by).toBe('owner');

    const { data: returns } = await supabaseAdmin
      .from('order_returns')
      .select('id')
      .eq('order_id', orderId);
    expect(returns ?? []).toEqual([]);
  });

  it('cancels a released COD order with no refund due and no rider payout', async () => {
    const orderId = await newOrder({
      orderStatus: 'confirmed',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      paidAt: null,
    });
    const provider = stubRazorpay({});
    await signInAdmin();

    const result = await cancelOrderByOwner(orderId, 'Out of stock');
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancelled_by).toBe('owner');
    expect(order.cancellation_stage).toBe(1);
    expect(Number(order.cancellation_refund_amount)).toBe(0);
    expect(order.payment_status).toBe('pending');
    expect(order.delivered_at).toBeNull();
    expect(provider.payments.refund).not.toHaveBeenCalled();

    const { data: returns } = await supabaseAdmin
      .from('order_returns')
      .select('id')
      .eq('order_id', orderId);
    expect(returns ?? []).toEqual([]);
  });

  it('preserves an assigned rider payout and counts it in weekly settlements without returns or OTPs', async () => {
    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone('76'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);
    const orderId = await newOrder({
      orderStatus: 'preparing',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: rider.id,
      riderEarning: 49,
      riderBasePay: 30,
      riderReturnPay: 15,
      riderPeakPay: 4,
    });
    await signInAdmin();

    const result = await cancelOrderByOwner(orderId, 'Rider unavailable');
    expect(result.success, result.success ? '' : result.error).toBe(true);
    if (result.success) expect(result.data.cancellation_stage).toBe(2);

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancelled_by).toBe('owner');
    expect(order.cancellation_stage).toBe(2);
    expect(order.rider_id).toBe(rider.id);
    expect(Number(order.rider_earning)).toBe(49);
    expect(Number(order.rider_base_pay)).toBe(30);
    expect(Number(order.rider_return_pay)).toBe(15);
    expect(Number(order.rider_peak_pay)).toBe(4);

    const { data: returns } = await supabaseAdmin
      .from('order_returns')
      .select('id')
      .eq('order_id', orderId);
    expect(returns ?? []).toEqual([]);
    const { data: returnOtps } = await supabaseAdmin
      .from('order_return_otps')
      .select('id')
      .eq('order_id', orderId);
    expect(returnOtps ?? []).toEqual([]);

    // The orders trigger stamps updated_at with the DB clock; allow a short
    // poll so the PC-clock upper bound in getWeeklyRiderPayouts catches up.
    let cancelledLegEarnings: number | undefined;
    let weekDeliveries: number | undefined;
    await vi.waitFor(
      async () => {
        const payouts = await getWeeklyRiderPayouts();
        expect(payouts.success, payouts.success ? '' : payouts.error).toBe(true);
        if (!payouts.success) return;
        const riderPayout = payouts.data?.find((p) => p.riderId === rider.id);
        expect(riderPayout).toBeDefined();
        cancelledLegEarnings = riderPayout?.cancelledLegEarnings;
        weekDeliveries = riderPayout?.weekDeliveries;
        expect(cancelledLegEarnings).toBe(49);
        expect(weekDeliveries).toBe(0);
      },
      { timeout: 15_000, interval: 300 },
    );
    expect(cancelledLegEarnings).toBe(49);
  });

  it('refuses one of two concurrent owner cancels for the same order', async () => {
    const orderId = await newOrder({ orderStatus: 'preparing' });
    await signInAdmin();

    const [first, second] = await Promise.all([
      cancelOrderByOwner(orderId, 'Out of stock'),
      cancelOrderByOwner(orderId, 'Kitchen closed'),
    ]);

    const successes = [first, second].filter((result) => result.success);
    const failures = [first, second].filter((result) => !result.success);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    if (!failures[0].success) {
      expect(failures[0].error).toMatch(/changed concurrently|refresh|no longer be cancelled/i);
    }

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancelled_by).toBe('owner');
    expect(['Out of stock', 'Kitchen closed']).toContain(order.cancel_reason);
  });
});
