import {
  createRider,
  getOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { mintAdminToken, mintRiderToken } from './support/auth';
import { e2eEnv } from './support/env';
import { expect, newRoleContext, test, type GeoPoint } from './support/fixtures';

/**
 * The full COD journey through the real UI:
 * customer menu -> checkout with detected location -> COD order ->
 * owner accept (after the free-cancel window) -> food ready -> pickup code ->
 * rider confirms pickup with the owner's code -> customer shows delivery code ->
 * rider confirms delivery with the code -> earnings credited.
 *
 * The rider is attached to the order by a DB fixture (instead of racing the
 * global broadcast queue, which any live order can win) and stays offline.
 */
test.describe('COD delivery journey @smoke', () => {
  test('customer, owner and rider complete a COD order end to end', async ({
    page: customerPage,
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);

    const suffix = uniqueSuffix();
    const customerName = `E2E COD ${suffix}`;
    const customerPhone = uniquePhone('98');
    resources.customerPhones.push(customerPhone);

    // Same point the customer detects during checkout and the rider reaches at
    // handover (~1.1 km from the restaurant, inside the delivery radius).
    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };

    // ── 1. Customer places a COD order ─────────────────────────────────────
    await customerPage.context().grantPermissions(['geolocation']);
    await customerPage.context().setGeolocation(deliveryPoint);

    await customerPage.goto('/');
    const addButton = customerPage.locator('button[aria-label^="Add "]').first();
    await expect(addButton).toBeVisible();
    await addButton.click();

    const checkoutLink = customerPage.locator('a[href="/checkout"]').first();
    await expect(checkoutLink).toBeVisible();
    await checkoutLink.click();
    await expect(customerPage).toHaveURL(/\/checkout$/);

    await customerPage.locator('#customer-name').fill(customerName);
    await customerPage.locator('#customer-phone').fill(customerPhone);
    await customerPage.getByTestId('delivery-location-row').click();
    await expect(customerPage.getByTestId('add-address-sheet')).toBeVisible();
    await customerPage.locator('#delivery-address').fill('123 E2E Lane, Test City');
    await customerPage.getByTestId('use-current-location-btn').click();
    await expect(customerPage.getByText('Location Verified (In Range)')).toBeVisible({
      timeout: 25_000,
    });
    await customerPage.getByTestId('address-sheet-close').click();
    await expect(customerPage.getByTestId('add-address-sheet')).toBeHidden();

    await customerPage.getByRole('button', { name: /Cash on Delivery/i }).click();

    // Menu prices can drift mid-run (offers/pricing); consent to the server
    // total if checkout raises the confirmation modal before creating the order.
    const successPattern = /\/checkout\/success/;
    const priceConfirm = customerPage.locator('[data-testid="price-confirm"]');
    await Promise.race([
      customerPage.waitForURL(successPattern, { timeout: 60_000 }),
      priceConfirm.waitFor({ state: 'visible', timeout: 60_000 }),
    ]);
    if (await priceConfirm.isVisible()) {
      await priceConfirm.click();
      await customerPage.waitForURL(successPattern, { timeout: 60_000 });
    }

    const orderId = new URL(customerPage.url()).searchParams.get('order_id');
    expect(orderId, 'checkout success URL must carry order_id').toBeTruthy();
    if (!orderId) throw new Error('missing order id');
    resources.orderIds.push(orderId);

    const created = await getOrder(orderId);
    expect(created.order_status).toBe('confirmed');
    expect(created.payment_method).toBe('cod');
    expect(created.payment_status).toBe('pending');
    expect(created.delivery_code_required).toBe(true);
    expect(Number(created.total_amount)).toBeGreaterThan(0);

    // ── 2. Attach a throwaway rider (DB fixture) ───────────────────────────
    const rider = await createRider({
      name: `E2E Rider ${suffix}`,
      phone: uniquePhone('97'),
    });
    resources.riderIds.push(rider.id);

    const assign = await supabase
      .from('orders')
      .update({ rider_id: rider.id })
      .eq('id', orderId);
    if (assign.error) throw new Error(`Failed to assign rider: ${assign.error.message}`);

    // ── 3. Owner accepts (waits out the free-cancel window) ────────────────
    const adminToken = await mintAdminToken();
    const ownerContext = await newRoleContext(browser, { baseURL: e2eEnv.baseURL });
    await ownerContext.addCookies([
      {
        name: 'admin_session',
        value: adminToken,
        url: e2eEnv.baseURL,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    const ownerPage = await ownerContext.newPage();

    let pickupCode = '';
    let deliveryCode = '';

    const riderContext = await newRoleContext(browser, {
      baseURL: e2eEnv.baseURL,
      geolocation: deliveryPoint,
    });
    const riderPage = await riderContext.newPage();

    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      // The bell popup only receives confirmed orders after the shared release
      // window; admin layout polls every 15s, so allow window + one poll.
      const popup = ownerPage.locator('[data-testid="new-order-popup"]', {
        hasText: customerName,
      });
      await expect(popup).toBeVisible({ timeout: 75_000 });
      await popup.getByRole('button', { name: /Accept Order/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('preparing');

      // Reload so the order list reflects the accepted state (the bell path
      // updates the popup, not the dashboard client's list).
      await ownerPage.reload();
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: /Food Is Ready/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('ready');

      const pickupPanel = card.locator('[data-testid="pickup-code-panel"]');
      await expect(pickupPanel).toBeVisible({ timeout: 15_000 });
      pickupCode = ((await pickupPanel.locator('span.tabular-nums').textContent()) ?? '').trim();
      expect(pickupCode).toMatch(/^\d{4,6}$/);

      // ── 4. Rider confirms pickup with the owner's code ───────────────────
      const riderToken = await mintRiderToken(rider);
      await riderContext.addCookies([
        {
          name: 'rider_session',
          value: riderToken,
          url: e2eEnv.baseURL,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);

      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();

      const pickupInput = riderPage.locator(`#pickup-code-${orderId}`);
      await expect(pickupInput).toBeVisible({ timeout: 20_000 });
      await pickupInput.fill(pickupCode);
      await riderPage.getByRole('button', { name: /Confirm pickup/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 25_000 })
        .toBe('out_for_delivery');

      // ── 5. Customer tracking reveals the handover code ────────────────────
      await customerPage.goto(`/track/order/${orderId}`);
      await expect(customerPage.locator('[data-testid="order-status-heading"]')).toContainText(
        /out for delivery/i
      );

      const handoverCodeEl = customerPage.locator(
        '[data-testid="delivery-handover-code-value"]'
      );
      await expect(handoverCodeEl).toBeVisible();
      deliveryCode = ((await handoverCodeEl.textContent()) ?? '').replace(/\D/g, '');
      expect(deliveryCode).toMatch(/^\d{4}$/);

      // ── 6. Rider delivers with the customer's code ────────────────────────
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
      expect(delivered.payment_status).toBe('paid');
      expect(delivered.delivered_at).toBeTruthy();
      expect(delivered.pickup_otp_verified_at).toBeTruthy();
      expect(delivered.delivery_code_verified_at).toBeTruthy();
      expect(Number(delivered.rider_earning)).toBeGreaterThan(0);
      expect(Number(delivered.lat)).toBeCloseTo(deliveryPoint.latitude, 5);
      expect(Number(delivered.lng)).toBeCloseTo(deliveryPoint.longitude, 5);

      // Settlement invariant: the delivery credits the rider's totals once.
      const { data: riderRow, error: riderError } = await supabase
        .from('riders')
        .select('total_deliveries, total_earnings')
        .eq('id', rider.id)
        .single();
      if (riderError || !riderRow) {
        throw new Error(`Failed to read rider totals: ${riderError?.message ?? 'no row'}`);
      }
      expect(riderRow.total_deliveries).toBe(1);
      expect(Number(riderRow.total_earnings)).toBeCloseTo(Number(delivered.rider_earning), 2);

      // ── 7. Customer tracker shows delivered ───────────────────────────────
      await customerPage.reload();
      await expect(customerPage.locator('[data-testid="order-status-heading"]')).toContainText(
        /delivered/i
      );
      await expect(customerPage.locator('[data-testid="tracker-step-delivered"]')).toHaveAttribute(
        'data-step-status',
        'current'
      );
    } finally {
      await ownerContext.close();
      await riderContext.close();
    }
  });
});
