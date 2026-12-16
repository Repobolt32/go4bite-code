import type { Page } from '@playwright/test';
import {
  createRider,
  getOrder,
  resolveRestaurantId,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { signCustomerSession } from './support/auth';
import { e2eEnv } from './support/env';
import { expect, test, type E2EResources } from './support/fixtures';

/**
 * Customer cancellation money rules through the real tracker UI:
 * - Stage 0 (free-cancel window, nothing accepted): refund == order total.
 * - Stage 2 (rider assigned): refund == total - delivery fee - cancellation fee,
 *   and a paid online order moves into the requires_refund queue.
 *
 * Orders are seeded as paid/online without a provider payment id: the stored
 * entitlement and refund queue flag are the product decision this gate guards.
 */
const TOTAL = 240;
const DELIVERY_FEE = 40;
const SEED_ITEMS = [{ id: 'e2e-cancel-probe', name: 'Cancel Probe Dish', price: 200, quantity: 1 }];

async function seedPaidOrder(options: {
  customerName: string;
  phone: string;
  orderStatus: 'confirmed' | 'preparing';
  riderId: string | null;
  paidAtMs: number;
}): Promise<string> {
  const restaurantId = await resolveRestaurantId();
  const paidAt = new Date(options.paidAtMs).toISOString();
  const { data, error } = await supabase
    .from('orders')
    .insert({
      restaurant_id: restaurantId,
      customer_name: options.customerName,
      customer_phone: options.phone,
      delivery_address: '21 Refund Road, Test City',
      items: SEED_ITEMS,
      total_amount: TOTAL,
      delivery_fee: DELIVERY_FEE,
      discount_amount: 0,
      tax_amount: 0,
      distance_km: 3,
      lat: e2eEnv.restoLat,
      lng: e2eEnv.restoLng,
      payment_method: 'online',
      payment_status: 'paid',
      razorpay_payment_id: null,
      order_status: options.orderStatus,
      rider_id: options.riderId,
      paid_at: paidAt,
      created_at: paidAt,
      delivery_code_required: false,
    })
    .select('id')
    .single();
  if (error || !data) {
    throw new Error(`Failed to seed cancellation order: ${error?.message ?? 'no row'}`);
  }
  return data.id as string;
}

async function openCancelSheet(
  page: Page,
  orderId: string,
  phone: string
): Promise<void> {
  await page.context().addCookies([
    {
      name: 'customer_session',
      value: await signCustomerSession(phone, [orderId]),
      url: e2eEnv.baseURL,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);

  await page.goto(`/track/order/${orderId}`);
  await expect(page.locator('[data-testid="order-status-heading"]')).toBeVisible();

  await page.locator('button:visible', { hasText: /^Cancel Order$/ }).first().click();
  await expect(page.locator('#cancel-reason-input')).toBeVisible();
}

async function confirmCancellation(
  page: Page,
  orderId: string,
  reason: string
): Promise<void> {
  await page.locator('#cancel-reason-input').fill(reason);
  await page.getByRole('button', { name: /Yes, Cancel Order/ }).click();

  await expect(page.getByRole('heading', { name: 'ORDER CANCELLED' })).toBeVisible({
    timeout: 20_000,
  });
  await expect
    .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
    .toBe('cancelled');
}

async function cancelThroughTracker(
  page: Page,
  orderId: string,
  phone: string
): Promise<void> {
  await openCancelSheet(page, orderId, phone);
  await confirmCancellation(page, orderId, 'E2E smoke cancellation');
}

async function cancellationFee(): Promise<number> {
  const { data, error } = await supabase
    .from('restaurant_settings')
    .select('cancellation_fee')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw new Error(`Failed to read cancellation_fee: ${error.message}`);
  return Number((data as { cancellation_fee?: number | string | null } | null)?.cancellation_fee ?? 0);
}

test.describe('Customer cancellation and refund rules @smoke', () => {
  test('stage 0: cancelling inside the free window refunds the full total', async ({
    page,
    resources,
  }: {
    page: Page;
    resources: E2EResources;
  }) => {
    const suffix = uniqueSuffix();
    const phone = uniquePhone('96');
    resources.customerPhones.push(phone);

    // A slightly future anchor keeps the order inside the 30s free-cancel
    // window for the whole test instead of racing a cold page load.
    const orderId = await seedPaidOrder({
      customerName: `E2E Cancel ${suffix}`,
      phone,
      orderStatus: 'confirmed',
      riderId: null,
      paidAtMs: Date.now() + 15_000,
    });
    resources.orderIds.push(orderId);

    await cancelThroughTracker(page, orderId, phone);

    const order = await getOrder(orderId);
    expect(order.cancelled_by).toBe('customer');
    expect(order.cancellation_stage).toBe(0);
    expect(Number(order.cancellation_refund_amount)).toBeCloseTo(TOTAL, 2);
    // Paid online money must move into the refund queue, never stay "paid".
    expect(order.payment_status).toBe('requires_refund');
  });

  test('stage 2: cancelling after rider assignment keeps the delivery and cancellation fees', async ({
    page,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const phone = uniquePhone('95');
    resources.customerPhones.push(phone);

    const rider = await createRider({
      name: `E2E Cancel Rider ${suffix}`,
      phone: uniquePhone('94'),
    });
    resources.riderIds.push(rider.id);

    const orderId = await seedPaidOrder({
      customerName: `E2E Cancel ${suffix}`,
      phone,
      orderStatus: 'preparing',
      riderId: rider.id,
      paidAtMs: Date.now() - 10 * 60_000,
    });
    resources.orderIds.push(orderId);

    const fee = await cancellationFee();
    expect(fee + DELIVERY_FEE).toBeLessThanOrEqual(TOTAL);

    await cancelThroughTracker(page, orderId, phone);

    const order = await getOrder(orderId);
    expect(order.cancelled_by).toBe('customer');
    expect(order.cancellation_stage).toBe(2);
    expect(Number(order.cancellation_refund_amount)).toBeCloseTo(
      TOTAL - DELIVERY_FEE - fee,
      2
    );
    expect(Number(order.cancellation_refund_amount)).toBeLessThan(TOTAL);
    expect(order.payment_status).toBe('requires_refund');
  });

  test('COD cancellation after the free window records stage-1 entitlement and keeps payment pending', async ({
    page,
    resources,
  }: {
    page: Page;
    resources: E2EResources;
  }) => {
    const suffix = uniqueSuffix();
    const phone = uniquePhone('96');
    resources.customerPhones.push(phone);

    const orderId = await seedOrder({
      customerName: `E2E COD Cancel ${suffix}`,
      phone,
      orderStatus: 'confirmed',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      createdAt: new Date(Date.now() - 65_000).toISOString(),
      totalAmount: TOTAL,
      deliveryFee: DELIVERY_FEE,
      distanceKm: 3,
      lat: e2eEnv.restoLat,
      lng: e2eEnv.restoLng,
      items: SEED_ITEMS,
    });
    resources.orderIds.push(orderId);

    await openCancelSheet(page, orderId, phone);
    const sheet = page.locator('[data-testid="cancel-confirmation-sheet"]');
    await expect(sheet).toContainText(/Late cancellation — refund may be partial/i);
    await expect(sheet.locator('[data-testid="cancel-refund-confirm"]')).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Keep Order' })).toBeVisible();

    await confirmCancellation(page, orderId, 'E2E COD late cancellation');

    const fee = await cancellationFee();
    const order = await getOrder(orderId);
    expect(order.cancelled_by).toBe('customer');
    expect(order.cancellation_stage).toBe(1);
    expect(Number(order.cancellation_refund_amount)).toBeCloseTo(
      Math.max(0, TOTAL - Math.min(fee, TOTAL)),
      2
    );
    // COD has taken no money: it must never enter the online refund queue or
    // show the online refund copy on the tracker.
    expect(order.payment_status).toBe('pending');
    expect(order.cancel_reason).toBe('E2E COD late cancellation');
    expect(order.delivered_at).toBeNull();
    await expect(page.locator('[data-testid="cancelled-refund-amount"]')).toHaveCount(0);
  });
});
