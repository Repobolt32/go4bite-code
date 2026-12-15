import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { resetE2ERateLimits } from './e2eRateLimit';

/**
 * PR smoke: the customer free-cancel window gates the owner.
 *
 * A confirmed order still inside CANCEL_FREE_WINDOW_SECONDS is hidden from the
 * owner surface; once the window passes it appears and is actionable. The
 * anchor is paid_at for online orders (created_at for COD).
 */

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase = createClient(supabaseUrl, supabaseKey);

const TIMESTAMP = Date.now().toString().slice(-6);
const CUSTOMER_PHONE = `94${Date.now().toString().slice(-8)}`;
const CUSTOMER_NAME = `E2E_WINDOW_${TIMESTAMP}`;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test-admin-password';
const RESTO_LAT = Number(process.env.NEXT_PUBLIC_RESTO_LAT || 24.7975);
const RESTO_LNG = Number(process.env.NEXT_PUBLIC_RESTO_LNG || 85.01);

let orderId = '';

async function resolveRestaurantId(): Promise<string> {
  const tenant = process.env.NEXT_PUBLIC_RESTO_ID || 'go4bite';
  const { data, error } = await supabase
    .from('restaurants')
    .select('id')
    .eq('restaurant_id', tenant)
    .maybeSingle();
  if (error || !data) throw new Error(`Failed to resolve restaurant tenant ${tenant}: ${error?.message}`);
  return data.id as string;
}

test.describe('Customer free-cancel window', () => {
  test.beforeAll(async () => {
    await resetE2ERateLimits();
    const restaurantId = await resolveRestaurantId();
    const { data, error } = await supabase
      .from('orders')
      .insert({
        restaurant_id: restaurantId,
        customer_name: CUSTOMER_NAME,
        customer_phone: CUSTOMER_PHONE,
        delivery_address: '7 Window Lane, Test City',
        items: [{ id: 'e2e-window-probe', name: 'Window Probe Dish', price: 200, quantity: 1 }],
        total_amount: 240,
        delivery_fee: 40,
        discount_amount: 0,
        tax_amount: 0,
        distance_km: 3,
        lat: RESTO_LAT,
        lng: RESTO_LNG,
        payment_method: 'online',
        payment_status: 'paid',
        razorpay_payment_id: `pay_e2e_window_${Date.now()}`,
        order_status: 'confirmed',
        paid_at: new Date().toISOString(),
        delivery_code_required: false,
      })
      .select('id')
      .single();
    if (error || !data) throw new Error(`Failed to seed release-window order: ${error?.message}`);
    orderId = data.id as string;
  });

  test.afterAll(async () => {
    if (orderId) {
      await supabase.from('order_items').delete().eq('order_id', orderId);
      await supabase.from('orders').delete().eq('id', orderId);
    }
    await supabase.from('customers').delete().eq('phone', CUSTOMER_PHONE);
  });

  test('owner cannot see or accept until the window ends', async ({ page }) => {
    test.setTimeout(90000);

    await page.goto('/admin/login');
    await page.waitForSelector('input[placeholder="••••••••"]', { timeout: 15000 });
    await page.fill('input[placeholder="••••••••"]', ADMIN_PASSWORD);
    await page.click('button:has-text("Unlock Dashboard")');
    await page.waitForURL('/admin/orders', { timeout: 20000 });
    await page.waitForSelector('text=Owner Dashboard', { timeout: 15000 });

    // Inside the window: neither the card nor the new-order popup may render.
    await expect(page.getByText(CUSTOMER_NAME)).toHaveCount(0);
    await expect(page.locator(`[data-testid="new-order-popup"]:has-text("${CUSTOMER_NAME}")`)).toHaveCount(0);

    // Move the anchor past the window, then reload: the same order is now
    // released and the owner can act on it.
    const releasedAt = new Date(Date.now() - 31_000).toISOString();
    const { error } = await supabase.from('orders').update({ paid_at: releasedAt }).eq('id', orderId);
    expect(error, error?.message).toBeNull();

    await page.reload();
    await page.waitForSelector('text=Owner Dashboard', { timeout: 15000 });
    await expect(page.getByText(CUSTOMER_NAME).first()).toBeVisible({ timeout: 20000 });
    await expect(
      page.locator(`[data-testid="new-order-popup"]:has-text("${CUSTOMER_NAME}")`),
    ).toBeVisible({ timeout: 20000 });
  });
});
