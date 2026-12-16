import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const razorpayMocks = vi.hoisted(() => ({
  getRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: razorpayMocks.getRazorpayClient,
}));

import { cancelOrder } from '@/app/actions/orderActions';
import { signCustomerSession } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  seedOrder,
  createRider,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-CANCEL-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];
let restoreBaseline: () => Promise<void>;

interface RazorpayStub {
  payments: {
    fetch: ReturnType<typeof vi.fn>;
    refund: ReturnType<typeof vi.fn>;
  };
}

function stubRazorpay(options: {
  payment?: { amount: number; amount_refunded?: number; fee?: number };
  refund?: { id: string; status: string; amount?: number };
  refundThrows?: Error;
}): RazorpayStub {
  const payment = options.payment ?? { amount: 24000, amount_refunded: 0, fee: 0 };
  const stub: RazorpayStub = {
    payments: {
      fetch: vi.fn(async () => payment),
      refund: vi.fn(async () => {
        if (options.refundThrows) throw options.refundThrows;
        return options.refund ?? { id: 'rfnd_test', status: 'processed', amount: 24000 };
      }),
    },
  };
  razorpayMocks.getRazorpayClient.mockResolvedValue(stub as never);
  return stub;
}

async function signInCustomer(phone: string, orderId: string): Promise<void> {
  const token = await signCustomerSession(phone, [orderId], true);
  integrationRequest.setCookie('customer_session', token);
}

async function newOnlinePaidOrder(overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('89');
  phones.push(phone);
  const now = new Date().toISOString();
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'confirmed',
    paymentMethod: 'online',
    paymentStatus: 'paid',
    totalAmount: 240,
    deliveryFee: 40,
    distanceKm: 3,
    durationSeconds: 900,
    lat: 24.81,
    lng: 85.01,
    razorpayPaymentId: `pay_TEST_${uniqueSuffix()}`,
    razorpayOrderId: `order_TEST_${uniqueSuffix()}`,
    createdAt: now,
    paidAt: now,
    ...overrides,
  });
  createdOrderIds.push(id);
  return { id, phone };
}

describe('cancelOrder refund execution against the real DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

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

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    await restoreBaseline?.();
  }, 60_000);

  it('stage 0 online cancellation refunds the full total and closes only on provider processed', async () => {
    const { id, phone } = await newOnlinePaidOrder();
    const provider = stubRazorpay({
      payment: { amount: 24000, amount_refunded: 0, fee: 0 },
      refund: { id: 'rfnd_stage0', status: 'processed', amount: 24000 },
    });
    await signInCustomer(phone, id);

    const result = await cancelOrder(id, 'Changed my mind');
    expect(result.success, result.success ? '' : result.error).toBe(true);
    if (!result.success) return;

    expect(result.data).toMatchObject({
      id,
      order_status: 'cancelled',
      cancelled_by: 'customer',
      cancellation_stage: 0,
      cancellation_refund_amount: 240,
    });

    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(provider.payments.refund.mock.calls[0][0]).toBe(
      (await getOrder(id)).razorpay_payment_id,
    );
    expect(provider.payments.refund.mock.calls[0][1]).toMatchObject({ amount: 24000 });

    const order = await getOrder(id);
    expect(order.order_status).toBe('cancelled');
    expect(order.payment_status).toBe('refunded');
    expect(order.refund_status).toBe('refunded');
    expect(Number(order.refunded_amount)).toBe(240);
    expect(order.cancellation_stage).toBe(0);
    expect(Number(order.cancellation_refund_amount)).toBe(240);
    expect(order.cancel_reason).toBe('Changed my mind');
    expect(order.delivered_at).toBeNull();
  });

  it('keeps refund_processing when the provider accepts but has not processed the refund', async () => {
    const { id, phone } = await newOnlinePaidOrder();
    stubRazorpay({
      payment: { amount: 24000, amount_refunded: 0, fee: 0 },
      refund: { id: 'rfnd_pending', status: 'pending', amount: 24000 },
    });
    await signInCustomer(phone, id);

    const result = await cancelOrder(id, 'Provider still processing');
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const order = await getOrder(id);
    expect(order.order_status).toBe('cancelled');
    expect(order.payment_status).toBe('refund_processing');
    expect(order.refund_status).not.toBe('refunded');
    expect(Number(order.refunded_amount ?? 0)).toBe(0);
  });

  it('recomputes stage 2 refund net of the delivery fee and passes the paise amount to the provider', async () => {
    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone('88'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const past = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { id, phone } = await newOnlinePaidOrder({
      riderId: rider.id,
      riderEarning: 30,
      createdAt: past,
      paidAt: past,
    });
    const provider = stubRazorpay({
      payment: { amount: 24000, amount_refunded: 0, fee: 0 },
      refund: { id: 'rfnd_stage2', status: 'processed', amount: 20000 },
    });
    await signInCustomer(phone, id);

    const result = await cancelOrder(id, 'Rider already assigned');
    expect(result.success, result.success ? '' : result.error).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      cancellation_stage: 2,
      cancellation_refund_amount: 200,
    });

    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(provider.payments.refund.mock.calls[0][1]).toMatchObject({ amount: 20000 });

    const order = await getOrder(id);
    expect(order.order_status).toBe('cancelled');
    expect(order.payment_status).toBe('refunded');
    expect(order.refund_status).toBe('refunded');
    expect(Number(order.refunded_amount)).toBe(200);
    expect(order.cancellation_stage).toBe(2);
    expect(Number(order.cancellation_refund_amount)).toBe(200);
  });

  it('cancels COD without calling the payment provider or marking a refund', async () => {
    const phone = uniquePhone('87');
    phones.push(phone);
    const now = new Date().toISOString();
    const id = await seedOrder({
      customerName: `${TAG}-COD`,
      phone,
      orderStatus: 'confirmed',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      createdAt: now,
    });
    createdOrderIds.push(id);
    const provider = stubRazorpay({});
    await signInCustomer(phone, id);

    const result = await cancelOrder(id, 'COD cancel');
    expect(result.success, result.success ? '' : result.error).toBe(true);
    if (!result.success) return;
    expect(result.data.order_status).toBe('cancelled');
    expect(provider.payments.refund).not.toHaveBeenCalled();
    expect(provider.payments.fetch).not.toHaveBeenCalled();

    const order = await getOrder(id);
    expect(order.order_status).toBe('cancelled');
    expect(order.payment_status).toBe('pending');
    expect(order.refund_status).not.toBe('refunded');
  });

  it('rejects a session that does not own the order and leaves the row unchanged', async () => {
    const { id } = await newOnlinePaidOrder();
    const provider = stubRazorpay({});
    const otherPhone = uniquePhone('86');
    phones.push(otherPhone);
    await signInCustomer(otherPhone, '00000000-0000-4000-8000-000000000000');

    const result = await cancelOrder(id, 'Not mine');
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe('Not authorized to cancel this order');
    expect(provider.payments.refund).not.toHaveBeenCalled();

    const order = await getOrder(id);
    expect(order.order_status).toBe('confirmed');
    expect(order.payment_status).toBe('paid');
    expect(order.cancellation_stage).toBeNull();
  });

  it('rejects cancellation without an authenticated session', async () => {
    const { id } = await newOnlinePaidOrder();
    integrationRequest.reset();

    const result = await cancelOrder(id, 'No session');
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe('Not authorized to cancel this order');

    const order = await getOrder(id);
    expect(order.order_status).toBe('confirmed');
  });
});
