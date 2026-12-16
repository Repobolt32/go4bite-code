import {
  createRider,
  expectedRiderPayout,
  getOrder,
  readPayoutConfig,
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
  newRoleContext,
  test,
  type GeoPoint,
} from './support/fixtures';

/**
 * Owner-facing order gates that depend on time and role state:
 * - A confirmed order stays hidden from the owner until the customer's
 *   free-cancel window ends (COD anchors on created_at).
 * - Manual dispatch closes an unassigned ready order (pickup code + audit
 *   fields) and lets the owner complete delivery, which marks COD paid.
 */
test.describe('Owner release window and manual dispatch @smoke', () => {
  test('confirmed order stays hidden until the free-cancel window ends, then accepts', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const customerName = `E2E Release ${suffix}`;
    const phone = uniquePhone('93');
    resources.customerPhones.push(phone);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      const orderId = await seedOrder({
        customerName,
        phone,
        orderStatus: 'confirmed',
        paymentMethod: 'cod',
        paymentStatus: 'pending',
        createdAt: new Date().toISOString(),
      });
      resources.orderIds.push(orderId);

      await ownerPage.reload();
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      // Inside the 30s window: neither the dashboard list nor the bell popup
      // may expose the order to the owner.
      await expect(ownerPage.locator('.glass-card', { hasText: customerName })).toHaveCount(0);
      await expect(
        ownerPage.locator('[data-testid="new-order-popup"]', { hasText: customerName })
      ).toHaveCount(0);

      const releasedAt = new Date(Date.now() - 60_000).toISOString();
      const { error: backdateError } = await supabase
        .from('orders')
        .update({ created_at: releasedAt })
        .eq('id', orderId);
      if (backdateError) {
        throw new Error(`[e2e] Failed to backdate created_at: ${backdateError.message}`);
      }

      await ownerPage.reload();
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(
        ownerPage.locator('[data-testid="new-order-popup"]', { hasText: customerName })
      ).toBeVisible({ timeout: 75_000 });

      await card.getByRole('button', { name: /Accept Order/i }).click();
      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('preparing');

      const accepted = await getOrder(orderId);
      expect(accepted.accepted_at).toBeTruthy();
    } finally {
      await ownerContext.close();
    }
  });

  test('manual dispatch on an unassigned ready order lets the owner close delivery', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const customerName = `E2E Manual ${suffix}`;
    const phone = uniquePhone('94');
    resources.customerPhones.push(phone);

    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: null,
      riderEarning: null,
      lat: deliveryPoint.latitude,
      lng: deliveryPoint.longitude,
      distanceKm: 3,
    });
    resources.orderIds.push(orderId);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const customerContext = await newRoleContext(browser, { baseURL: e2eEnv.baseURL });
    const customerPage = await customerContext.newPage();
    try {
      await ownerPage.goto('/admin/orders');
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible();

      await card.getByRole('button', { name: /Manual dispatch/i }).click();
      await expect(
        ownerPage.getByText('Manual dispatch recorded - no rider assigned')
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
      expect(dispatched.rider_id).toBeNull();
      expect(dispatched.rider_earning).toBeNull();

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

      // The card moves to Out for Delivery with the manual-dispatch badge,
      // and the owner can close it because no rider is assigned.
      await expect(card).toContainText(/out for delivery/i);
      await expect(card.getByText('Manual dispatch', { exact: true })).toBeVisible();
      await card.getByRole('button', { name: 'Delivered', exact: true }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('delivered');

      const delivered = await getOrder(orderId);
      expect(delivered.delivered_at).toBeTruthy();
      expect(delivered.payment_status).toBe('paid');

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
      ).toContainText(/delivered/i);
      await expect(
        customerPage.locator('[data-testid="tracker-step-delivered"]')
      ).toHaveAttribute('data-step-status', 'current');
    } finally {
      await ownerContext.close();
      await customerContext.close();
    }
  });

  test('owner override settles a rider-held delivery with an audit reason and credits the rider', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(120_000);
    const suffix = uniqueSuffix();
    const customerName = `E2E Override ${suffix}`;
    const phone = uniquePhone('93');
    resources.customerPhones.push(phone);

    const rider = await createRider({
      name: `E2E Override Rider ${suffix}`,
      phone: uniquePhone('92'),
    });
    resources.riderIds.push(rider.id);

    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: rider.id,
      riderEarning: null,
      lat: e2eEnv.restoLat + 0.01,
      lng: e2eEnv.restoLng,
      distanceKm: 3,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    resources.orderIds.push(orderId);

    const expectedEarning = expectedRiderPayout(3, await readPayoutConfig());

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });

      // A reason shorter than 3 characters is refused before any server call.
      ownerPage.once('dialog', (dialog) => dialog.accept('no'));
      await card.getByRole('button', { name: 'Override', exact: true }).click();
      await expect(
        ownerPage.locator('[aria-live="polite"]').getByText(/Give a short reason/i)
      ).toBeVisible();
      await expect(card.getByText(/Override failed:/i)).toHaveCount(0);
      const unchanged = await getOrder(orderId);
      expect(unchanged.order_status).toBe('out_for_delivery');
      expect(unchanged.delivery_override_at).toBeNull();
      expect(unchanged.delivery_override_reason).toBeNull();

      const reason = 'Rider at door — GPS stale';
      ownerPage.once('dialog', (dialog) => dialog.accept(reason));
      await card.getByRole('button', { name: 'Override', exact: true }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('delivered');

      const delivered = await getOrder(orderId);
      expect(delivered.delivery_override_reason).toBe(reason);
      expect(delivered.delivery_override_by).toBe('owner');
      expect(delivered.delivery_override_at).toBeTruthy();
      expect(delivered.delivered_at).toBeTruthy();
      expect(delivered.payment_status).toBe('paid');
      expect(Number(delivered.rider_earning)).toBe(expectedEarning);

      const { data: riderRow, error: riderError } = await supabase
        .from('riders')
        .select('total_deliveries, total_earnings')
        .eq('id', rider.id)
        .single();
      if (riderError || !riderRow) {
        throw new Error(`[e2e] Failed to read rider totals: ${riderError?.message ?? 'no row'}`);
      }
      expect(riderRow.total_deliveries).toBe(1);
      expect(Number(riderRow.total_earnings)).toBeCloseTo(expectedEarning, 2);
    } finally {
      await ownerContext.close();
    }
  });
});
