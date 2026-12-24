import type { Page } from '@playwright/test';
import {
  createRider,
  expectedRiderPayout,
  getOrder,
  readPayoutConfig,
  resolveRestaurantId,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { signCustomerSession } from './support/auth';
import { e2eEnv } from './support/env';
import {
  expect,
  newAdminContext,
  newRiderContext,
  newRoleContext,
  test,
  type GeoPoint,
} from './support/fixtures';

const RAZORPAY_CHECKOUT_URL = 'https://checkout.razorpay.com/v1/checkout.js';

/**
 * Only the external Razorpay checkout widget is stubbed. Everything else —
 * createOrder, generateRazorpayOrder (a real provider test-mode call),
 * verifyPaymentSignature and order state transitions — runs on the server.
 */
const RAZORPAY_STUB_SOURCE = `
(() => {
  const state = { opened: 0, options: null };
  window.__razorpayE2E = state;
  function Razorpay(options) {
    state.options = options;
    this.on = function () { return this; };
    this.open = function () { state.opened += 1; };
  }
  window.Razorpay = Razorpay;
})();
`;

async function stubRazorpayCheckout(page: Page): Promise<void> {
  await page.route(RAZORPAY_CHECKOUT_URL, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: RAZORPAY_STUB_SOURCE,
    });
  });
}

/** Fail fast instead of silently hitting live payment infrastructure. */
async function assertRazorpayTestMode(): Promise<void> {
  const keys = [
    e2eEnv.razorpayPublicKeyId,
    e2eEnv.razorpayKeyId,
    e2eEnv.razorpayKeySecret,
  ];
  if (!keys.every((value) => value.length > 0)) {
    throw new Error('[e2e] Razorpay test credentials are incomplete');
  }
  const restaurantId = await resolveRestaurantId();
  const { data } = await supabase
    .from('restaurant_payment_settings')
    .select('razorpay_key_id')
    .eq('restaurant_id', restaurantId)
    .maybeSingle();
  const dbKey = (data as { razorpay_key_id?: string | null } | null)?.razorpay_key_id;
  if (dbKey && !dbKey.startsWith('rzp_test_')) {
    throw new Error(
      '[e2e] DB-saved Razorpay key is not test-mode; refusing live provider calls'
    );
  }
}

test.describe('Online Razorpay order path @smoke', () => {
  test('online checkout creates a pending order and a forged payment callback is rejected', async ({
    page,
    resources,
  }) => {
    test.setTimeout(240_000);
    await assertRazorpayTestMode();

    const suffix = uniqueSuffix();
    const customerName = `E2E Online ${suffix}`;
    const phone = uniquePhone('92');
    resources.customerPhones.push(phone);

    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    await page.context().grantPermissions(['geolocation']);
    await page.context().setGeolocation(deliveryPoint);

    await stubRazorpayCheckout(page);

    await page.goto('/');
    const addButton = page.locator('button[aria-label^="Add "]').first();
    await expect(addButton).toBeVisible();
    await addButton.click();

    const checkoutLink = page.locator('a[href="/checkout"]').first();
    await expect(checkoutLink).toBeVisible();
    await checkoutLink.click();
    await expect(page).toHaveURL(/\/checkout$/);

    await page.locator('#customer-name').fill(customerName);
    await page.locator('#customer-phone').fill(phone);
    await page.getByTestId('delivery-location-row').click();
    await expect(page.getByTestId('add-address-sheet')).toBeVisible();
    await page.locator('#delivery-address').fill('123 E2E Lane, Test City');
    await page.getByTestId('use-current-location-btn').click();
    await expect(page.getByText('Location Verified (In Range)')).toBeVisible({
      timeout: 25_000,
    });
    await page.getByTestId('address-sheet-close').click();
    await expect(page.getByTestId('add-address-sheet')).toBeHidden();

    const payButton = page.getByRole('button', { name: /Pay & Order/i });
    await expect(payButton).toBeEnabled({ timeout: 20_000 });
    await payButton.click();

    // Quote/pricing drift may raise the server-total consent modal before or
    // after the order row exists; consent and wait for the stubbed widget open.
    const priceConfirm = page.locator('[data-testid="price-confirm"]');
    const openedCount = () =>
      page.evaluate(() => {
        const w = window as unknown as { __razorpayE2E?: { opened?: number } };
        return w.__razorpayE2E?.opened ?? 0;
      });
    await expect
      .poll(
        async () => {
          if (await priceConfirm.isVisible()) return 'modal';
          return (await openedCount()) > 0 ? 'opened' : 'pending';
        },
        { timeout: 60_000 }
      )
      .not.toBe('pending');
    if (await priceConfirm.isVisible()) {
      await priceConfirm.click();
    }
    await expect.poll(openedCount, { timeout: 60_000 }).toBeGreaterThan(0);

    let orderId = '';
    await expect
      .poll(
        async () => {
          const { data } = await supabase
            .from('orders')
            .select('id')
            .eq('customer_phone', phone)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          orderId = (data?.id as string | undefined) ?? '';
          return orderId;
        },
        { timeout: 15_000 }
      )
      .not.toBe('');
    resources.orderIds.push(orderId);

    const created = await getOrder(orderId);
    expect(created.payment_method).toBe('online');
    expect(created.payment_status).toBe('pending');
    expect(created.order_status).toBe('created');
    expect(created.razorpay_order_id).toBeTruthy();
    expect(created.paid_at).toBeNull();
    expect(created.razorpay_payment_id).toBeNull();

    const stubState = await page.evaluate(() => {
      const w = window as unknown as {
        __razorpayE2E?: {
          opened?: number;
          options?: {
            amount?: number;
            order_id?: string;
            key?: string;
            handler?: (response: unknown) => Promise<void>;
          };
        };
      };
      const s = w.__razorpayE2E;
      return {
        opened: s?.opened ?? 0,
        amount: s?.options?.amount ?? null,
        orderId: s?.options?.order_id ?? null,
        key: s?.options?.key ?? null,
        hasHandler: typeof s?.options?.handler === 'function',
      };
    });
    expect(stubState.opened).toBeGreaterThan(0);
    expect(stubState.orderId).toBe(created.razorpay_order_id);
    expect(stubState.amount).toBe(Math.round(Number(created.total_amount) * 100));
    expect(stubState.key).toMatch(/^rzp_test_/);
    expect(stubState.hasHandler).toBe(true);

    // Forged callback: the server must reject the HMAC before any provider
    // capture lookup and leave the order unpaid. One orphaned test-mode
    // provider order remains (no charge, no capture).
    await page.evaluate(
      async (response) => {
        const w = window as unknown as {
          __razorpayE2E?: { options?: { handler?: (r: unknown) => Promise<void> } };
        };
        await w.__razorpayE2E?.options?.handler?.(response);
      },
      {
        razorpay_order_id: created.razorpay_order_id,
        razorpay_payment_id: `pay_e2e_forged_${suffix}`,
        razorpay_signature: 'invalid',
      }
    );

    await expect(page.getByText('Signature verification failed.')).toBeVisible({
      timeout: 20_000,
    });
    const afterForged = await getOrder(orderId);
    expect(afterForged.payment_status).toBe('pending');
    expect(afterForged.order_status).toBe('created');
    expect(afterForged.paid_at).toBeNull();
    expect(afterForged.razorpay_payment_id).toBeNull();
    await expect(page).toHaveURL(/\/checkout$/);
  });

  test('a captured online order completes owner dispatch, rider delivery and credits the rider once', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);
    const suffix = uniqueSuffix();
    const customerName = `E2E Online Paid ${suffix}`;
    const phone = uniquePhone('92');
    resources.customerPhones.push(phone);

    const payoutConfig = await readPayoutConfig();
    const expectedEarning = expectedRiderPayout(3, payoutConfig);
    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    const paidAt = new Date(Date.now() - 60_000).toISOString();

    const rider = await createRider({
      name: `E2E Online Rider ${suffix}`,
      phone: uniquePhone('91'),
    });
    resources.riderIds.push(rider.id);

    const seededPaymentId = `pay_e2e_seed_${suffix}`;
    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'confirmed',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      riderId: rider.id,
      riderEarning: null,
      lat: deliveryPoint.latitude,
      lng: deliveryPoint.longitude,
      distanceKm: 3,
      paidAt,
      createdAt: paidAt,
      razorpayOrderId: `order_e2e_seed_${suffix}`,
      razorpayPaymentId: seededPaymentId,
      withDeliveryCode: true,
    });
    resources.orderIds.push(orderId);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const riderContext = await newRiderContext(browser, rider, {
      geolocation: deliveryPoint,
    });
    const riderPage = await riderContext.newPage();
    const customerContext = await newRoleContext(browser, { baseURL: e2eEnv.baseURL });
    const customerPage = await customerContext.newPage();
    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      let card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: /Accept Order/i }).click();
      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('preparing');

      await ownerPage.reload();
      card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: /Food Ready/i }).click();
      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('ready');

      await ownerPage.reload();
      card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: /Manual dispatch/i }).click();
      await expect(
        ownerPage.getByText('Manual dispatch recorded with the assigned rider')
      ).toBeVisible();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('out_for_delivery');

      const dispatched = await getOrder(orderId);
      expect(dispatched.pickup_otp_verified_at).toBeTruthy();
      expect(dispatched.manual_dispatch).toBe(true);
      expect(dispatched.manual_dispatch_note).toBe(
        'Owner dispatch: visual pickup code confirmed'
      );
      expect(dispatched.rider_started_at).toBeTruthy();
      expect(dispatched.rider_id).toBe(rider.id);

      const { data: pickupCode, error: pickupCodeError } = await supabase
        .from('order_pickup_codes')
        .select('closed_at, closed_reason, closed_by')
        .eq('order_id', orderId)
        .single();
      if (pickupCodeError || !pickupCode) {
        throw new Error(
          `[e2e] Failed to read pickup code row: ${pickupCodeError?.message ?? 'no row'}`
        );
      }
      expect(pickupCode.closed_at).toBeTruthy();
      expect(pickupCode.closed_reason).toBe('dispatched');
      expect(pickupCode.closed_by).toBe('owner');

      // Customer tracker reveals the handover code to the buyer.
      await customerContext.addCookies([
        {
          name: 'customer_session',
          value: await signCustomerSession(phone, [orderId]),
          url: e2eEnv.baseURL,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);
      await customerPage.goto(`/track/order/${orderId}`);
      await expect(
        customerPage.locator('[data-testid="order-status-heading"]')
      ).toContainText(/out for delivery/i);
      const handoverCodeEl = customerPage.locator(
        '[data-testid="delivery-handover-code-value"]'
      );
      await expect(handoverCodeEl).toBeVisible();
      const deliveryCode = ((await handoverCodeEl.textContent()) ?? '').replace(/\D/g, '');
      expect(deliveryCode).toMatch(/^\d{4}$/);

      // Rider confirms delivery with the customer's code.
      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      const deliveredButton = riderPage.getByRole('button', {
        name: 'Delivered',
        exact: true,
      });
      await expect(deliveredButton).toBeVisible({ timeout: 20_000 });
      await deliveredButton.click();

      const dialog = riderPage.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await dialog.locator(`#delivery-code-${orderId}`).fill(deliveryCode);
      await dialog.getByRole('button', { name: /Yes, Delivered/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('delivered');

      const delivered = await getOrder(orderId);
      expect(delivered.delivered_at).toBeTruthy();
      expect(delivered.pickup_otp_verified_at).toBeTruthy();
      expect(delivered.delivery_code_verified_at).toBeTruthy();
      expect(delivered.payment_status).toBe('paid');
      expect(delivered.razorpay_payment_id).toBe(seededPaymentId);
      expect(Number(delivered.rider_earning)).toBeCloseTo(expectedEarning, 2);

      const { data: riderRow, error: riderError } = await supabase
        .from('riders')
        .select('total_deliveries, total_earnings')
        .eq('id', rider.id)
        .single();
      if (riderError || !riderRow) {
        throw new Error(
          `[e2e] Failed to read rider totals: ${riderError?.message ?? 'no row'}`
        );
      }
      expect(riderRow.total_deliveries).toBe(1);
      expect(Number(riderRow.total_earnings)).toBeCloseTo(
        Number(delivered.rider_earning),
        2
      );

      await customerPage.reload();
      await expect(
        customerPage.locator('[data-testid="order-status-heading"]')
      ).toContainText(/delivered/i);
      await expect(
        customerPage.locator('[data-testid="tracker-step-delivered"]')
      ).toHaveAttribute('data-step-status', 'current');
    } finally {
      await ownerContext.close();
      await riderContext.close();
      await customerContext.close();
    }
  });
});
