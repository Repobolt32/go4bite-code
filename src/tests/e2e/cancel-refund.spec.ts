import { test, expect, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import bcrypt from 'bcryptjs';
import { resetE2ERateLimits } from './e2eRateLimit';
import { setCustomerSession } from './e2eSession';

/**
 * PR smoke: the customer cancellation money rule.
 *
 * Stage 0 (nothing accepted): refund == order total.
 * Stage 2 (rider assigned): refund == total - delivery fee - cancellation fee.
 *
 * Orders are seeded paid/online without a provider payment id: the stored
 * entitlement and the requires_refund flag are the product decision this gate
 * protects. Real provider refund execution is covered nightly by
 * e2e-refund-paths.spec.ts.
 */

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase = createClient(supabaseUrl, supabaseKey);

const TIMESTAMP = Date.now().toString().slice(-6);
const TEST_PREFIX = `E2E_CANCEL_${TIMESTAMP}`;
const STAGE0_PHONE = `96${Date.now().toString().slice(-8)}`;
const STAGE2_PHONE = `95${Date.now().toString().slice(-8)}`;
const RESTO_LAT = Number(process.env.NEXT_PUBLIC_RESTO_LAT || 24.7975);
const RESTO_LNG = Number(process.env.NEXT_PUBLIC_RESTO_LNG || 85.01);

const TOTAL = 240;
const DELIVERY_FEE = 40;
const ITEMS = [{ id: 'e2e-cancel-probe', name: 'Cancel Probe Dish', price: 200, quantity: 1 }];

let restaurantId = '';
let riderId = '';
let stage0OrderId = '';
let stage2OrderId = '';

type OrderRow = {
  order_status: string;
  payment_status: string;
  cancellation_stage: number | null;
  cancellation_refund_amount: number | null;
};

async function readOrder(orderId: string): Promise<OrderRow | null> {
  const { data } = await supabase
    .from('orders')
    .select('order_status, payment_status, cancellation_stage, cancellation_refund_amount')
    .eq('id', orderId)
    .single();
  return (data as OrderRow | null) ?? null;
}

async function seedOrder(options: {
  phone: string;
  orderStatus: 'confirmed' | 'preparing';
  riderId: string | null;
  anchorOffsetMs: number;
}): Promise<string> {
  const at = new Date(Date.now() + options.anchorOffsetMs).toISOString();
  const { data, error } = await supabase
    .from('orders')
    .insert({
      restaurant_id: restaurantId,
      customer_name: `${TEST_PREFIX}_${options.phone.slice(-4)}`,
      customer_phone: options.phone,
      delivery_address: '21 Refund Road, Test City',
      items: ITEMS,
      total_amount: TOTAL,
      delivery_fee: DELIVERY_FEE,
      discount_amount: 0,
      tax_amount: 0,
      distance_km: 3,
      lat: RESTO_LAT,
      lng: RESTO_LNG,
      payment_method: 'online',
      payment_status: 'paid',
      razorpay_payment_id: null,
      order_status: options.orderStatus,
      rider_id: options.riderId,
      paid_at: at,
      created_at: at,
      delivery_code_required: false,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`Failed to seed cancellation order: ${error?.message}`);
  return data.id as string;
}

async function cancelThroughTracker(page: Page, orderId: string, phone: string) {
  await setCustomerSession(page, phone, [orderId]);
  await page.goto(`/track/order/${orderId}`);
  await expect(page.getByTestId('order-status-heading')).toBeVisible({ timeout: 20000 });

  const cancelButton = page.locator('button:visible', { hasText: /^Cancel Order$/ }).first();
  await expect(cancelButton).toBeVisible({ timeout: 15000 });
  await cancelButton.click();

  const reason = page.locator('#cancel-reason-input');
  await expect(reason).toBeVisible({ timeout: 10000 });
  await reason.fill('E2E smoke cancellation');
  await page.getByRole('button', { name: /Yes, Cancel Order/ }).click();

  await expect(page.getByRole('heading', { name: 'ORDER CANCELLED' })).toBeVisible({ timeout: 20000 });
  await expect.poll(async () => (await readOrder(orderId))?.order_status, { timeout: 20000 }).toBe('cancelled');
}

async function cleanup() {
  for (const id of [stage0OrderId, stage2OrderId].filter(Boolean)) {
    await supabase.from('order_items').delete().eq('order_id', id);
    await supabase.from('orders').delete().eq('id', id);
  }
  stage0OrderId = '';
  stage2OrderId = '';
  await supabase.from('customers').delete().in('phone', [STAGE0_PHONE, STAGE2_PHONE]);
  if (riderId) {
    await supabase.from('riders').delete().eq('id', riderId);
    riderId = '';
  }
}

test.describe('Cancel and refund rules', () => {
  test.beforeAll(async () => {
    await resetE2ERateLimits();

    const tenant = process.env.NEXT_PUBLIC_RESTO_ID || 'go4bite';
    const { data: restaurant, error: restaurantError } = await supabase
      .from('restaurants')
      .select('id')
      .eq('restaurant_id', tenant)
      .maybeSingle();
    if (restaurantError || !restaurant) {
      throw new Error(`Failed to resolve restaurant tenant ${tenant}: ${restaurantError?.message}`);
    }
    restaurantId = restaurant.id as string;

    const hashedPassword = await bcrypt.hash('testpass', 10);
    const { data: rider, error: riderError } = await supabase
      .from('riders')
      .insert({
        name: `${TEST_PREFIX}_Rider`,
        phone: `9994${TIMESTAMP}`,
        username: `${TEST_PREFIX}_user`,
        password_hash: hashedPassword,
        is_active: true,
        is_online: false,
      })
      .select('id')
      .single();
    if (riderError || !rider) throw new Error(`Failed to seed cancellation rider: ${riderError?.message}`);
    riderId = rider.id as string;

    // Stage 0 is the free-cancel window itself. A slightly future anchor keeps
    // the order inside the window for the whole test instead of racing a cold
    // /track compile against a 30 s countdown.
    stage0OrderId = await seedOrder({
      phone: STAGE0_PHONE,
      orderStatus: 'confirmed',
      riderId: null,
      anchorOffsetMs: 15_000,
    });
    stage2OrderId = await seedOrder({
      phone: STAGE2_PHONE,
      orderStatus: 'preparing',
      riderId,
      anchorOffsetMs: -10 * 60_000,
    });
  });

  test.afterAll(cleanup);

  test('stage 0 cancels for the full total', async ({ page }) => {
    test.setTimeout(90000);
    await cancelThroughTracker(page, stage0OrderId, STAGE0_PHONE);

    const order = await readOrder(stage0OrderId);
    expect(order?.cancellation_stage).toBe(0);
    expect(Number(order?.cancellation_refund_amount)).toBeCloseTo(TOTAL, 2);
    // Paid online money must move into the refund queue, never stay "paid".
    expect(order?.payment_status).toBe('requires_refund');
  });

  test('stage 2 keeps the delivery fee and stays below the total', async ({ page }) => {
    test.setTimeout(90000);
    await cancelThroughTracker(page, stage2OrderId, STAGE2_PHONE);

    const { data: settings } = await supabase
      .from('restaurant_settings')
      .select('cancellation_fee')
      .eq('id', 1)
      .maybeSingle();
    const fee = Number((settings as { cancellation_fee?: number | string | null } | null)?.cancellation_fee ?? 0);
    expect(fee + DELIVERY_FEE).toBeLessThanOrEqual(TOTAL);

    const order = await readOrder(stage2OrderId);
    expect(order?.cancellation_stage).toBe(2);
    expect(Number(order?.cancellation_refund_amount)).toBeCloseTo(TOTAL - DELIVERY_FEE - fee, 2);
    expect(Number(order?.cancellation_refund_amount)).toBeLessThan(TOTAL);
    expect(order?.payment_status).toBe('requires_refund');
  });
});
