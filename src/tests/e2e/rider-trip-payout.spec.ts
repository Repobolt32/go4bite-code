import {
  createRider,
  getOrder,
  readPayoutConfig,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import {
  expect,
  newAdminContext,
  newRiderContext,
  test,
  type GeoPoint,
} from './support/fixtures';

const RETURN_RATE_PER_KM = 4;
const PEAK_PAY_AMOUNT = 15;

interface AppSettingsSnapshot {
  delivery_flat_upto_2_km: number;
  delivery_per_km_above_2: number;
  rider_base_flat_upto_2_km: number;
  rider_base_per_km_above_2: number;
  return_pay_enabled: boolean;
  return_pay_per_km: number;
  peak_pay_enabled: boolean;
  peak_pay_start: string | null;
  peak_pay_end: string | null;
  peak_pay_amount: number;
}

interface RestaurantHoursSnapshot {
  open_time: string | null;
  close_time: string | null;
}

function activeIstWindow(): { start: string; end: string } {
  // Single daily IST window (start < end) guaranteed to cover current IST time
  // with headroom for the checkout step.
  const ist = new Date(Date.now() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (minutes >= 23 * 60 + 50) {
    return { start: '23:45', end: '23:59' };
  }
  return { start: '00:00', end: '23:59' };
}

function expectedBasePay(
  distanceKm: number,
  flatUpTo2Km: number,
  perKmAbove2: number,
): number {
  return distanceKm <= 2 ? flatUpTo2Km : Math.round(distanceKm * perKmAbove2);
}

/**
 * Acceptance flow for Spec #176 / Ticket #182:
 * 1. Owner enables return pay and peak pay in Delivery & payouts settings.
 * 2. Customer places a COD order inside the IST peak window.
 * 3. Owner accepts; online rider sees the combined trip payout as one price on
 *    the offer popup (no return/peak/bonus breakdown labels) and accepts it.
 * 4. Rider completes pickup & delivery handover; owner reserves and confirms
 *    the settlement and verifies Base pay, Return pay, Peak pay, and Final
 *    payable in both the payouts table and Settlement History.
 */
test.describe('Rider trip payout — return pay and peak pay acceptance', () => {
  test('owner configures return + peak pay, rider sees single price on offer, and settlement snapshots components', async ({
    page: customerPage,
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);

    const { data: appSnap, error: appErr } = await supabase
      .from('app_settings')
      .select(
        'delivery_flat_upto_2_km, delivery_per_km_above_2, rider_base_flat_upto_2_km, rider_base_per_km_above_2, return_pay_enabled, return_pay_per_km, peak_pay_enabled, peak_pay_start, peak_pay_end, peak_pay_amount',
      )
      .eq('id', 'global')
      .single();
    if (appErr || !appSnap) {
      throw new Error(`[e2e] Failed to snapshot app_settings: ${appErr?.message ?? 'no row'}`);
    }
    const originalApp = appSnap as unknown as AppSettingsSnapshot;

    const { data: hoursSnap, error: hoursErr } = await supabase
      .from('restaurant_settings')
      .select('open_time, close_time')
      .eq('id', 1)
      .single();
    if (hoursErr || !hoursSnap) {
      throw new Error(`[e2e] Failed to snapshot restaurant_settings: ${hoursErr?.message ?? 'no row'}`);
    }
    const originalHours = hoursSnap as unknown as RestaurantHoursSnapshot;

    const suffix = uniqueSuffix();
    const customerName = `E2E Trip ${suffix}`;
    const customerPhone = uniquePhone('96');
    resources.customerPhones.push(customerPhone);

    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };

    const rider = await createRider({
      name: `E2E Trip Rider ${suffix}`,
      phone: uniquePhone('95'),
      isOnline: true,
    });
    resources.riderIds.push(rider.id);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const riderContext = await newRiderContext(browser, rider, {
      geolocation: deliveryPoint,
    });
    const riderPage = await riderContext.newPage();

    try {
      // ── 1. Owner enables return pay and peak pay via Settings UI ──────────
      const window = activeIstWindow();
      await ownerPage.goto('/admin/settings?tab=delivery');
      await expect(ownerPage.getByRole('heading', { name: 'Delivery & payouts' })).toBeVisible();

      const returnToggle = ownerPage.getByLabel('Enable return pay');
      await expect(returnToggle).toBeEnabled({ timeout: 20_000 });
      await returnToggle.check();
      await ownerPage.getByLabel('Return pay rate (₹/km)').fill(String(RETURN_RATE_PER_KM));

      await ownerPage.getByLabel('Enable peak pay').check();
      await ownerPage.getByLabel('Peak pay start time').fill(window.start);
      await ownerPage.getByLabel('Peak pay end time').fill(window.end);
      await ownerPage.getByLabel('Peak pay amount (₹/order)').fill(String(PEAK_PAY_AMOUNT));

      // Leave operating hours open so checkout is reachable at any hour of the day.
      await ownerPage.getByLabel('Opens at').fill('');
      await ownerPage.getByLabel('Closes at').fill('');

      await expect(ownerPage.locator('[data-testid="delivery-rate-preview"]')).toContainText(
        `Peak ₹${PEAK_PAY_AMOUNT}`,
      );

      await ownerPage.getByRole('button', { name: /Save delivery settings/i }).click();
      await expect(ownerPage.getByText('Delivery settings saved.')).toBeVisible({
        timeout: 15_000,
      });

      const feeConfig = await readPayoutConfig();

      // ── 2. Customer places a COD order inside the peak window ─────────────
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
      await customerPage.locator('#delivery-address').fill('42 E2E Trip Payout Ave');
      await customerPage.getByTestId('use-current-location-btn').click();
      await expect(customerPage.getByText('Location Verified (In Range)')).toBeVisible({
        timeout: 25_000,
      });
      await customerPage.getByTestId('address-sheet-close').click();
      await expect(customerPage.getByTestId('add-address-sheet')).toBeHidden();

      await customerPage.getByRole('button', { name: /Cash on Delivery/i }).click();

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

      const { data: orderRow, error: orderFetchErr } = await supabase
        .from('orders')
        .select('distance_km, rider_base_pay, rider_return_pay, rider_peak_pay, rider_earning')
        .eq('id', orderId)
        .single();
      if (orderFetchErr || !orderRow) {
        throw new Error(`[e2e] Failed to read created order breakdown: ${orderFetchErr?.message ?? 'no row'}`);
      }

      const distanceKm = Number(orderRow.distance_km ?? 0);
      expect(distanceKm).toBeGreaterThan(0);
      const basePay = expectedBasePay(distanceKm, feeConfig.flatUpTo2Km, feeConfig.perKmAbove2);
      const returnPay = Math.round(distanceKm * RETURN_RATE_PER_KM);
      const peakPay = PEAK_PAY_AMOUNT;
      const expectedTotal = basePay + returnPay + peakPay;

      expect(Number(orderRow.rider_base_pay)).toBe(basePay);
      expect(Number(orderRow.rider_return_pay)).toBe(returnPay);
      expect(Number(orderRow.rider_peak_pay)).toBe(peakPay);
      expect(Number(orderRow.rider_earning)).toBe(expectedTotal);

      // ── 3. Owner accepts; rider sees single combined total on offer popup ─
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(customerName)}`);
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      const popup = ownerPage.locator('[data-testid="new-order-popup"]', {
        hasText: customerName,
      });
      await expect(popup).toBeVisible({ timeout: 75_000 });
      await popup.getByRole('button', { name: /Accept Order/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('preparing');

      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();

      // Dismiss any older stray unassigned offers on the shared dev DB until our
      // order's offer modal is displayed.
      for (let attempt = 0; attempt < 10; attempt++) {
        const offerModal = riderPage.locator('[data-testid="broadcast-offer"]');
        await expect(offerModal).toBeVisible({ timeout: 25_000 });
        const offeredId = await offerModal.getAttribute('data-order-id');
        if (offeredId === orderId) break;
        await riderPage.locator('[data-testid="broadcast-reject-btn"]').click();
        await expect(offerModal).toBeHidden({ timeout: 10_000 });
        await riderPage.reload();
      }

      const targetOffer = riderPage.locator(
        `[data-testid="broadcast-offer"][data-order-id="${orderId}"]`,
      );
      await expect(targetOffer).toBeVisible({ timeout: 20_000 });
      await expect(targetOffer).toContainText(`₹${expectedTotal}`);
      await expect(targetOffer).not.toContainText(/return|peak|bonus|base/i);

      await targetOffer.locator('[data-testid="broadcast-accept-btn"]').click();
      await expect
        .poll(async () => (await getOrder(orderId)).rider_id, { timeout: 20_000 })
        .toBe(rider.id);

      // ── 4. Food ready, pickup OTP, delivery handover ──────────────────────
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(customerName)}`);
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await card.getByRole('button', { name: /Food Is Ready/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('ready');

      const pickupPanel = card.locator('[data-testid="pickup-code-panel"]');
      await expect(pickupPanel).toBeVisible({ timeout: 15_000 });
      const pickupCode = ((await pickupPanel.locator('span.tabular-nums').textContent()) ?? '').trim();
      expect(pickupCode).toMatch(/^\d{4,6}$/);

      await riderPage.reload();
      const pickupInput = riderPage.locator(`#pickup-code-${orderId}`);
      await expect(pickupInput).toBeVisible({ timeout: 20_000 });
      await pickupInput.fill(pickupCode);
      await riderPage.getByRole('button', { name: /Confirm pickup/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 25_000 })
        .toBe('out_for_delivery');

      await customerPage.goto(`/track/order/${orderId}`);
      const handoverCodeEl = customerPage.locator('[data-testid="delivery-handover-code-value"]');
      await expect(handoverCodeEl).toBeVisible({ timeout: 20_000 });
      const deliveryCode = ((await handoverCodeEl.textContent()) ?? '').replace(/\D/g, '');
      expect(deliveryCode).toMatch(/^\d{4}$/);

      const deliveredBtn = riderPage.getByRole('button', { name: 'Delivered', exact: true });
      await expect(deliveredBtn).toBeVisible({ timeout: 20_000 });
      await deliveredBtn.click();

      const dialog = riderPage.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await dialog.locator(`#delivery-code-${orderId}`).fill(deliveryCode);
      await dialog.getByRole('button', { name: /Yes, Delivered/i }).click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('delivered');

      // ── 5. Owner weekly payouts & settlement history show breakdown ───────
      await ownerPage.goto('/admin/settlements');
      await expect(ownerPage.getByRole('heading', { name: 'Rider Settlements' })).toBeVisible();

      const payoutsRow = ownerPage.locator('tr', { hasText: rider.name });
      await expect(payoutsRow).toBeVisible({ timeout: 20_000 });
      await expect(payoutsRow.locator(`[data-testid="base-pay-${rider.id}"]`)).toContainText(
        `₹${basePay}`,
      );
      await expect(payoutsRow.locator(`[data-testid="return-pay-${rider.id}"]`)).toContainText(
        `₹${returnPay}`,
      );
      await expect(payoutsRow.locator(`[data-testid="peak-pay-${rider.id}"]`)).toContainText(
        `₹${peakPay}`,
      );
      await expect(payoutsRow.locator(`[data-testid="balance-${rider.id}"]`)).toContainText(
        `₹${expectedTotal}`,
      );

      let reserveDialog = '';
      ownerPage.once('dialog', (dlg) => {
        reserveDialog = dlg.message();
        dlg.accept().catch(() => {});
      });
      await payoutsRow.locator(`[data-testid="settle-${rider.id}"]`).click();

      await expect(
        payoutsRow.locator(`[data-testid="pending-confirm-${rider.id}"]`)
      ).toBeVisible({ timeout: 20_000 });
      expect(reserveDialog).toContain(`₹${expectedTotal}`);
      await expect(payoutsRow.locator(`[data-testid="paid-${rider.id}"]`)).toHaveText('—');

      let confirmDialog = '';
      ownerPage.once('dialog', (dlg) => {
        confirmDialog = dlg.message();
        dlg.accept().catch(() => {});
      });
      await payoutsRow.locator(`[data-testid="pending-confirm-${rider.id}"]`).click();
      await expect
        .poll(
          async () => {
            const { data } = await supabase
              .from('rider_settlement_requests')
              .select('status')
              .eq('rider_id', rider.id)
              .maybeSingle();
            return data?.status ?? '';
          },
          { timeout: 20_000 }
        )
        .toBe('confirmed');
      expect(confirmDialog).toContain(`₹${expectedTotal}`);

      await expect(payoutsRow.locator(`[data-testid="paid-${rider.id}"]`)).toContainText(
        `₹${expectedTotal}`,
      );
      await expect(payoutsRow.locator(`[data-testid="balance-${rider.id}"]`)).toContainText('₹0');

      const { data: requestRow, error: requestErr } = await supabase
        .from('rider_settlement_requests')
        .select('id, earnings_total, cash_amount')
        .eq('rider_id', rider.id)
        .eq('status', 'confirmed')
        .single();
      if (requestErr || !requestRow) {
        throw new Error(`[e2e] Failed to read settlement request: ${requestErr?.message ?? 'no row'}`);
      }
      expect(Number(requestRow.earnings_total)).toBe(expectedTotal);
      expect(Number(requestRow.cash_amount)).toBe(expectedTotal);

      const { data: paymentRow, error: paymentErr } = await supabase
        .from('rider_payments')
        .select('amount, confirmed_by')
        .eq('settlement_id', requestRow.id)
        .single();
      if (paymentErr || !paymentRow) {
        throw new Error(`[e2e] Failed to read rider payment: ${paymentErr?.message ?? 'no row'}`);
      }
      expect(Number(paymentRow.amount)).toBe(expectedTotal);
      expect(paymentRow.confirmed_by).toBe('owner');

      const { count: legacyCount } = await supabase
        .from('rider_settlements')
        .select('id', { count: 'exact', head: true })
        .eq('rider_id', rider.id);
      expect(legacyCount ?? 0).toBe(0);

      await ownerPage.reload();
      await ownerPage.getByPlaceholder('Search rider...').fill(rider.name);
      const historyId = requestRow.id as string;
      await expect(
        ownerPage.locator(`[data-testid="settlement-base-pay-${historyId}"]`),
      ).toContainText(`₹${basePay}`);
      await expect(
        ownerPage.locator(`[data-testid="settlement-return-pay-${historyId}"]`),
      ).toContainText(`₹${returnPay}`);
      await expect(
        ownerPage.locator(`[data-testid="settlement-peak-pay-${historyId}"]`),
      ).toContainText(`₹${peakPay}`);
      await expect(
        ownerPage.locator(`[data-testid="settlement-paid-${historyId}"]`),
      ).toContainText(`₹${expectedTotal}`);
    } finally {
      await ownerContext.close().catch(() => {});
      await riderContext.close().catch(() => {});
      await supabase
        .from('app_settings')
        .update({
          delivery_flat_upto_2_km: originalApp.delivery_flat_upto_2_km,
          delivery_per_km_above_2: originalApp.delivery_per_km_above_2,
          rider_base_flat_upto_2_km: originalApp.rider_base_flat_upto_2_km,
          rider_base_per_km_above_2: originalApp.rider_base_per_km_above_2,
          return_pay_enabled: originalApp.return_pay_enabled,
          return_pay_per_km: originalApp.return_pay_per_km,
          peak_pay_enabled: originalApp.peak_pay_enabled,
          peak_pay_start: originalApp.peak_pay_start,
          peak_pay_end: originalApp.peak_pay_end,
          peak_pay_amount: originalApp.peak_pay_amount,
        })
        .eq('id', 'global');
      await supabase
        .from('restaurant_settings')
        .update({
          open_time: originalHours.open_time,
          close_time: originalHours.close_time,
        })
        .eq('id', 1);
    }
  });
});
