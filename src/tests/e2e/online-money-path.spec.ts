import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import bcrypt from 'bcryptjs';
import { mintRiderToken } from './authTokens';
import { resetE2ERateLimits } from './e2eRateLimit';
import { setCustomerSession } from './e2eSession';

/**
 * PR smoke: the online money path, one actor boundary per step.
 *
 * customer checkout creates a real ONLINE order -> capture state -> owner
 * accepts, marks food ready, manually dispatches -> rider delivers with the
 * customer handover code -> rider money is credited exactly once.
 *
 * Provider capture is seeded, not webhooked: HUNT-012 makes the webhook fetch
 * the provider payment and refuse synthetic ids, so a signed fake event cannot
 * mark an order paid. Real capture is proven nightly by
 * e2e-webhook-integrity.spec.ts; this gate proves everything after capture.
 */

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase = createClient(supabaseUrl, supabaseKey);

const TIMESTAMP = Date.now().toString().slice(-6);
const TEST_PREFIX = `E2E_ONLINE_${TIMESTAMP}`;
const RIDER_PHONE = `9993${TIMESTAMP}`;
const CUSTOMER_PHONE = `97${Date.now().toString().slice(-8)}`;
const CUSTOMER_NAME = `${TEST_PREFIX}_Customer`;

const RESTO_LAT = Number(process.env.NEXT_PUBLIC_RESTO_LAT || 24.7975);
const RESTO_LNG = Number(process.env.NEXT_PUBLIC_RESTO_LNG || 85.01);
const DROP = { lat: RESTO_LAT + 0.01, lng: RESTO_LNG } as const;
const DROP_GEO = { latitude: DROP.lat, longitude: DROP.lng } as const;

const RAZORPAY_KEY_ID = process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test-admin-password';

let riderId = '';
let orderId = '';

async function readOrder() {
  const { data } = await supabase
    .from('orders')
    .select('order_status, payment_status, rider_earning, paid_at')
    .eq('id', orderId)
    .single();
  return data as {
    order_status: string;
    payment_status: string;
    rider_earning: number | null;
    paid_at: string | null;
  } | null;
}

async function cleanup() {
  if (orderId) {
    await supabase.from('order_returns').delete().eq('order_id', orderId);
    await supabase.from('order_pickup_codes').delete().eq('order_id', orderId);
    await supabase.from('order_pickup_otps').delete().eq('order_id', orderId);
    await supabase.from('order_items').delete().eq('order_id', orderId);
    await supabase.from('orders').delete().eq('id', orderId);
    orderId = '';
  }
  await supabase.from('customers').delete().eq('phone', CUSTOMER_PHONE);
  if (riderId) {
    await supabase.from('riders').delete().eq('id', riderId);
    riderId = '';
  }
}

test.describe('Online money path', () => {
  test.skip(
    !RAZORPAY_KEY_ID,
    'requires NEXT_PUBLIC_RAZORPAY_KEY_ID — online checkout is disabled without it',
  );

  test.beforeAll(async () => {
    await resetE2ERateLimits();

    const { data: staleRiders } = await supabase
      .from('riders')
      .select('id')
      .ilike('username', `${TEST_PREFIX}_%`);
    for (const rider of staleRiders ?? []) {
      await supabase.from('riders').delete().eq('id', rider.id);
    }

    const hashedPassword = await bcrypt.hash('testpass', 10);
    const { data: rider, error } = await supabase
      .from('riders')
      .insert({
        name: `${TEST_PREFIX}_Rider`,
        phone: RIDER_PHONE,
        username: `${TEST_PREFIX}_user`,
        password_hash: hashedPassword,
        is_active: true,
        is_online: true,
        current_location: DROP,
        location_updated_at: new Date().toISOString(),
        total_deliveries: 0,
        total_earnings: 0,
      })
      .select('id')
      .single();
    if (error || !rider) throw new Error(`Failed to seed smoke rider: ${error?.message}`);
    riderId = rider.id as string;
  });

  test.afterAll(cleanup);

  test('checkout -> paid -> owner -> rider -> rider earnings', async ({ page, context }) => {
    test.setTimeout(180000);

    await context.grantPermissions(['geolocation']);
    await context.setGeolocation(DROP_GEO);

    await test.step('customer: checkout creates the online order', async () => {
      await page.goto('/');
      await page.waitForSelector('button[aria-label^="Add"]', { timeout: 30000 });
      await page.locator('button[aria-label^="Add"]').first().click();

      const cartLink = page.locator('a[href="/checkout"]');
      await expect(cartLink).toBeVisible({ timeout: 30000 });
      await cartLink.click();
      await expect(page).toHaveURL(/\/checkout$/, { timeout: 15000 });
      await expect(page.locator('#customer-name')).toBeVisible({ timeout: 15000 });

      await page.fill('#customer-name', CUSTOMER_NAME);
      await page.fill('#customer-phone', CUSTOMER_PHONE);
      await page.fill('#delivery-address', '18 Online Lane, Test City');

      await page.getByRole('button', { name: /detect location/i }).click();
      await page.waitForSelector('input[name="lat"]', { state: 'attached', timeout: 30000 });

      // Pay is gated on the Razorpay SDK load; enabled proves the CSP-safe
      // checkout.js boot that the online path depends on.
      const payButton = page.locator('button[type="submit"]');
      await expect(payButton).toBeEnabled({ timeout: 45000 });
      await payButton.click();

      const priceConfirm = page.locator('[data-testid="price-confirm"]');
      await priceConfirm.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
      if (await priceConfirm.isVisible().catch(() => false)) await priceConfirm.click();

      // Order creation happens before the Razorpay modal opens, so the row is
      // the product output we assert here. The modal is abandoned next step.
      await expect
        .poll(
          async () => {
            const { data } = await supabase
              .from('orders')
              .select('id, payment_method, payment_status, order_status')
              .eq('customer_phone', CUSTOMER_PHONE)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle();
            if (data?.id) orderId = data.id as string;
            return data
              ? {
                  payment_method: data.payment_method,
                  payment_status: data.payment_status,
                  order_status: data.order_status,
                }
              : null;
          },
          { timeout: 60000 },
        )
        .toMatchObject({
          payment_method: 'online',
          payment_status: 'pending',
          order_status: 'created',
        });

      expect(orderId).toBeTruthy();
    });

    await test.step('payment: seed the captured state (provider proof is nightly)', async () => {
      // Outside the customer free-cancel window so the owner can accept.
      const paidAt = new Date(Date.now() - 60_000).toISOString();
      const { error } = await supabase
        .from('orders')
        .update({
          payment_status: 'paid',
          order_status: 'confirmed',
          paid_at: paidAt,
          razorpay_payment_id: `pay_e2e_smoke_${Date.now()}`,
        })
        .eq('id', orderId);
      expect(error, error?.message).toBeNull();
      expect((await readOrder())?.payment_status).toBe('paid');
    });

    await test.step('owner: accepts, marks food ready, dispatches', async () => {
      await page.goto('/admin/login');
      await page.waitForSelector('input[placeholder="••••••••"]', { timeout: 15000 });
      await page.fill('input[placeholder="••••••••"]', ADMIN_PASSWORD);
      await page.click('button:has-text("Unlock Dashboard")');
      await page.waitForURL('/admin/orders', { timeout: 20000 });
      await page.waitForSelector('text=Owner Dashboard', { timeout: 15000 });

      const popup = page.locator(`[data-testid="new-order-popup"]:has-text("${CUSTOMER_NAME}")`);
      await expect(popup).toBeVisible({ timeout: 30000 });
      await popup.getByRole('button', { name: 'Accept Order' }).click();
      await expect.poll(async () => (await readOrder())?.order_status, { timeout: 30000 }).toBe('preparing');

      const card = page.locator('.glass-card', { hasText: CUSTOMER_NAME });
      await card.getByRole('button', { name: /Food Ready/ }).click();
      await expect.poll(async () => (await readOrder())?.order_status, { timeout: 20000 }).toBe('ready');

      // Rider assignment is seeded: the broadcast/accept UI is exercised by
      // owner-rider-smoke and the nightly COD journey; this gate owns the
      // owner dispatch + rider handover path.
      const { error: assignError } = await supabase
        .from('orders')
        .update({ rider_id: riderId })
        .eq('id', orderId);
      expect(assignError, assignError?.message).toBeNull();

      await expect(card.getByRole('button', { name: /Manual dispatch/ })).toBeVisible({ timeout: 20000 });
      await card.getByRole('button', { name: /Manual dispatch/ }).click();
      await expect.poll(async () => (await readOrder())?.order_status, { timeout: 30000 }).toBe('out_for_delivery');
    });

    await test.step('rider: delivers with the customer handover code', async () => {
      await setCustomerSession(page, CUSTOMER_PHONE, [orderId]);
      await page.goto(`/track/order/${orderId}`);
      await expect(page.getByTestId('order-status-heading')).toContainText(/out for delivery/i, {
        timeout: 20000,
      });

      const codeCard = page.getByTestId('delivery-handover-code-card');
      await expect(codeCard).toBeVisible({ timeout: 15000 });
      const deliveryCode = (
        (await page.getByTestId('delivery-handover-code-value').textContent()) || ''
      ).trim();
      expect(deliveryCode).toMatch(/^\d{4}$/);

      // The delivery proof requires a fresh GPS fix at the drop pin.
      const { error: gpsError } = await supabase
        .from('riders')
        .update({ current_location: DROP, location_updated_at: new Date().toISOString() })
        .eq('id', riderId);
      expect(gpsError, gpsError?.message).toBeNull();

      const riderToken = await mintRiderToken({
        id: riderId,
        name: `${TEST_PREFIX}_Rider`,
        phone: RIDER_PHONE,
      });
      await context.addCookies([
        {
          name: 'rider_session',
          value: riderToken,
          domain: 'localhost',
          path: '/',
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);

      await page.goto('/rider/dashboard');
      await page.waitForSelector('text=Terminal', { timeout: 20000 });
      await page.getByRole('button', { name: 'Delivered', exact: true }).first().click();

      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible({ timeout: 10000 });
      await dialog.getByLabel(/customer delivery code/i).fill(deliveryCode);
      await dialog.getByRole('button', { name: /Yes, Delivered/ }).click();
      await expect(dialog).toBeHidden({ timeout: 20000 });

      await expect.poll(async () => (await readOrder())?.order_status, { timeout: 20000 }).toBe('delivered');
    });

    await test.step('money: rider is credited exactly the frozen earning', async () => {
      const order = await readOrder();
      expect(order?.payment_status).toBe('paid');

      const { data: rider } = await supabase
        .from('riders')
        .select('total_deliveries, total_earnings')
        .eq('id', riderId)
        .single();

      expect(rider?.total_deliveries).toBe(1);
      expect(Number(rider?.total_earnings ?? -1)).toBe(Number(order?.rider_earning ?? 0));
      expect(Number(order?.rider_earning ?? 0)).toBeGreaterThan(0);
    });
  });
});
