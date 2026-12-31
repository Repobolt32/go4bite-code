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
  test,
  type GeoPoint,
} from './support/fixtures';

const TOTAL = 240;
const DELIVERY_FEE = 40;

interface ReturnRow {
  id: string;
  status: string;
  rider_id: string;
  return_leg_earning: number | string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  handed_back_at: string | null;
}

interface ReturnOtpRow {
  attempts: number;
  otp_code: string;
  expires_at: string | null;
  locked_until: string | null;
}

async function getReturnRow(orderId: string): Promise<ReturnRow> {
  const { data, error } = await supabase
    .from('order_returns')
    .select(
      'id, status, rider_id, return_leg_earning, confirmed_by, confirmed_at, handed_back_at'
    )
    .eq('order_id', orderId)
    .single();
  if (error || !data) {
    throw new Error(`[e2e] Failed to read order_returns row: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as ReturnRow;
}

async function getReturnOtpRow(orderId: string): Promise<ReturnOtpRow> {
  const { data, error } = await supabase
    .from('order_return_otps')
    .select('attempts, otp_code, expires_at, locked_until')
    .eq('order_id', orderId)
    .single();
  if (error || !data) {
    throw new Error(
      `[e2e] Failed to read order_return_otps row: ${error?.message ?? 'no row'}`
    );
  }
  return data as unknown as ReturnOtpRow;
}

async function cancellationFee(): Promise<number> {
  const { data, error } = await supabase
    .from('restaurant_settings')
    .select('cancellation_fee')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw new Error(`[e2e] Failed to read cancellation_fee: ${error.message}`);
  return Number(
    (data as { cancellation_fee?: number | string | null } | null)?.cancellation_fee ?? 0
  );
}

async function cancelThroughTracker(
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

  const reason = page.locator('#cancel-reason-input');
  await expect(reason).toBeVisible();
  await reason.fill('E2E smoke stage-3 cancellation');
  await page.getByRole('button', { name: /Yes, Cancel Order/ }).click();

  await expect(page.getByRole('heading', { name: 'ORDER CANCELLED' })).toBeVisible({
    timeout: 20_000,
  });
  await expect
    .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
    .toBe('cancelled');
}

async function openRiderEarnings(page: Page): Promise<void> {
  await page.goto('/rider/dashboard');
  await expect(page.getByText('Terminal', { exact: true })).toBeVisible();
  for (let attempt = 0; attempt < 5; attempt++) {
    const reject = page.locator('[data-testid="broadcast-reject-btn"]');
    if (await reject.isVisible().catch(() => false)) {
      await reject.click();
    } else {
      break;
    }
  }
  await page.getByRole('button', { name: 'Earnings', exact: true }).click();
  await expect(page.locator('[data-testid="tab-payout"]')).toBeVisible({ timeout: 20_000 });
  await page.locator('[data-testid="tab-payout"]').click();
  await expect(page.locator('[data-testid="payout-card"]')).toBeVisible({ timeout: 20_000 });
}

/**
 * Post-pickup cancellation and rider settlement:
 * - Stage-3 cancel creates a pending return with an expected return-leg payout
 *   and a return OTP the owner can read.
 * - A wrong rider code counts an attempt; the owner's code marks the return
 *   handed back.
 * - Weekly settlement pays a completed return leg once and marks the week
 *   settled (settlement row then deleted by fixture teardown before rider).
 */
test.describe('Rider return handback and weekly settlement @smoke', () => {
  test('stage-3 cancel creates a return and the rider closes it with the owner code', async ({
    page: customerPage,
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);
    const suffix = uniqueSuffix();
    const customerName = `E2E Return ${suffix}`;
    const phone = uniquePhone('95');
    resources.customerPhones.push(phone);

    const payoutConfig = await readPayoutConfig();
    const expectedReturnLeg = expectedRiderPayout(3, payoutConfig);
    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    const nowIso = new Date().toISOString();

    const rider = await createRider({
      name: `E2E Return Rider ${suffix}`,
      phone: uniquePhone('94'),
    });
    resources.riderIds.push(rider.id);

    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      riderId: rider.id,
      riderEarning: null,
      lat: deliveryPoint.latitude,
      lng: deliveryPoint.longitude,
      distanceKm: 3,
      paidAt: nowIso,
      createdAt: nowIso,
      pickupOtpVerifiedAt: nowIso,
      razorpayPaymentId: null,
      deliveryCodeRequired: false,
    });
    resources.orderIds.push(orderId);

    const fee = await cancellationFee();
    expect(DELIVERY_FEE + fee).toBeLessThanOrEqual(TOTAL);

    await cancelThroughTracker(customerPage, orderId, phone);

    const cancelled = await getOrder(orderId);
    expect(cancelled.cancelled_by).toBe('customer');
    expect(cancelled.cancellation_stage).toBe(3);
    expect(Number(cancelled.cancellation_refund_amount)).toBeCloseTo(
      TOTAL - DELIVERY_FEE - fee,
      2
    );
    // No captured payment id is seeded, so the order waits in the refund queue
    // instead of calling the provider during this test.
    expect(cancelled.payment_status).toBe('requires_refund');

    const pendingReturn = await getReturnRow(orderId);
    expect(pendingReturn.status).toBe('pending');
    expect(pendingReturn.rider_id).toBe(rider.id);
    expect(pendingReturn.handed_back_at).toBeNull();
    expect(Number(pendingReturn.return_leg_earning)).toBeCloseTo(expectedReturnLeg, 2);

    const otpBefore = await getReturnOtpRow(orderId);
    expect(otpBefore.attempts).toBe(0);
    expect(Date.parse(otpBefore.expires_at ?? '')).toBeGreaterThan(Date.now());

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const riderContext = await newRiderContext(browser, rider);
    const riderPage = await riderContext.newPage();
    try {
      await ownerPage.goto(
        `/admin/orders?view=cancelled&cancelled_q=${encodeURIComponent(customerName)}`
      );
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await expect(
        ownerPage.getByRole('tab', { name: 'Cancelled', exact: true })
      ).toHaveAttribute('aria-selected', 'true');
      const ownerCard = ownerPage.locator(
        `[data-testid="cancelled-order-card"][data-order-id="${orderId}"]`,
      );
      await expect(ownerCard).toBeVisible({ timeout: 30_000 });
      await expect(ownerCard).toHaveAttribute('data-case', '1');
      await expect(ownerCard.getByText('Return Code:', { exact: true })).toBeVisible();
      const otpEl = ownerCard.locator('[data-testid="return-otp-code"]');
      await expect(otpEl).toHaveText(/^\d{4,10}$/, { timeout: 30_000 });
      const otp = ((await otpEl.textContent()) ?? '').trim();
      expect(otp).toMatch(/^\d{4,10}$/);

      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await expect(
        riderPage.getByText('Return to restaurant', { exact: true })
      ).toBeVisible({ timeout: 30_000 });

      const otpInput = riderPage.locator(`[data-testid="return-otp-input-${orderId}"]`);
      const otpSubmit = riderPage.locator(`[data-testid="return-otp-submit-${orderId}"]`);
      await expect(otpInput).toBeVisible();

      const wrong = otp === '0000' ? '1111' : '0000';
      await otpInput.fill(wrong);
      await otpSubmit.click();
      await expect(
        riderPage.getByText('Wrong code — check with the restaurant')
      ).toBeVisible({ timeout: 15_000 });
      await expect
        .poll(async () => (await getReturnOtpRow(orderId)).attempts, { timeout: 15_000 })
        .toBe(1);
      expect((await getReturnRow(orderId)).status).toBe('pending');

      await otpInput.fill(otp);
      await otpSubmit.click();
      await expect
        .poll(async () => (await getReturnRow(orderId)).status, { timeout: 15_000 })
        .toBe('returned');
      // The success refresh can unmount the whole return card before the
      // transient done marker is observed; accept either the marker or the
      // card disappearing, while rejecting a lingering error/input state.
      const doneMarker = riderPage.locator(`[data-testid="return-otp-done-${orderId}"]`);
      await expect
        .poll(
          async () =>
            (await doneMarker.isVisible().catch(() => false)) ||
            (await otpInput.count()) === 0,
          { timeout: 15_000 }
        )
        .toBe(true);

      const returned = await getReturnRow(orderId);
      expect(returned.confirmed_by).toBe('rider');
      expect(returned.confirmed_at).toBeTruthy();
      expect(returned.handed_back_at).toBeTruthy();

      // After the rider returns the food, the unresolved refund keeps the order
      // in the Cancelled tab as a read-only Case 2 card (no handoff controls).
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(customerName)}`);
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await expect(ownerPage.locator('.glass-card', { hasText: customerName })).toHaveCount(0);
      await expect(ownerPage.locator('#cancelled-orders-section')).toHaveCount(0);
      await expect(ownerPage.getByText(/Food Returns/)).toHaveCount(0);
      await ownerPage.goto(
        `/admin/orders?view=cancelled&cancelled_q=${encodeURIComponent(customerName)}`
      );
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await expect(
        ownerPage.getByRole('tab', { name: 'Cancelled', exact: true })
      ).toHaveAttribute('aria-selected', 'true');
      await expect(ownerPage.locator('#current-orders-section')).toHaveCount(0);
      await expect(ownerPage.getByText(/Food Returns/)).toHaveCount(0);
      const settledCard = ownerPage.locator(
        `[data-testid="cancelled-order-card"][data-order-id="${orderId}"]`,
      );
      await expect(settledCard).toBeVisible({ timeout: 20_000 });
      await expect(settledCard).toHaveAttribute('data-case', '2');
      await expect(settledCard.getByTestId('cancelled-status-pill')).toHaveText('CANCELLED');
      await expect(settledCard.getByTestId('cancelled-handoff-controls')).toHaveCount(0);
      await expect(settledCard.locator('[data-testid="return-otp-code"]')).toHaveCount(0);
    } finally {
      await ownerContext.close();
      await riderContext.close();
    }
  });

  test('reserve shows pending to both roles, confirm records one payment and settles the week', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);
    const suffix = uniqueSuffix();
    const nowIso = new Date().toISOString();
    const restaurantId = await resolveRestaurantId();

    const rider = await createRider({
      name: `E2E Settle Rider ${suffix}`,
      phone: uniquePhone('94'),
    });
    resources.riderIds.push(rider.id);

    const orderId = await seedOrder({
      customerName: `E2E Settle Order ${suffix}`,
      phone: uniquePhone('93'),
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      riderId: rider.id,
      riderEarning: null,
      lat: e2eEnv.restoLat,
      lng: e2eEnv.restoLng,
      distanceKm: 3,
      paidAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      razorpayPaymentId: null,
      cancellationStage: 3,
      cancellationRefundAmount: TOTAL - DELIVERY_FEE,
    });
    resources.orderIds.push(orderId);

    const { error: returnError } = await supabase.from('order_returns').insert({
      order_id: orderId,
      rider_id: rider.id,
      status: 'returned',
      return_leg_earning: 40,
      confirmed_by: 'rider',
      confirmed_at: nowIso,
      handed_back_at: nowIso,
      restaurant_id: restaurantId,
    });
    if (returnError) {
      throw new Error(`[e2e] Failed to seed order return: ${returnError.message}`);
    }

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const observerContext = await newAdminContext(browser);
    const observerPage = await observerContext.newPage();
    const riderContext = await newRiderContext(browser, rider);
    const riderPage = await riderContext.newPage();
    try {
      await ownerPage.goto('/admin/settlements');
      await expect(
        ownerPage.getByRole('heading', { name: 'Rider Settlements' })
      ).toBeVisible();

      const row = ownerPage.locator('tr', { hasText: rider.name });
      await expect(row).toBeVisible({ timeout: 20_000 });
      const balance = row.locator(`[data-testid="balance-${rider.id}"]`);
      const paid = row.locator(`[data-testid="paid-${rider.id}"]`);
      const debt = row.locator(`[data-testid="debt-${rider.id}"]`);
      await expect(balance).toContainText('₹40');
      await expect(paid).toHaveText('—');
      await expect(debt).toContainText('₹0');

      await openRiderEarnings(riderPage);
      await expect(riderPage.locator('[data-testid="payout-status"]')).toContainText(
        'Unsettled · ₹40 payable'
      );
      await expect(riderPage.locator('[data-testid="payout-cash-paid"]')).toHaveCount(0);

      let reserveDialog = '';
      ownerPage.once('dialog', (dialog) => {
        reserveDialog = dialog.message();
        dialog.accept().catch(() => {});
      });
      await row.locator(`[data-testid="settle-${rider.id}"]`).click();

      await expect(row.locator(`[data-testid="pending-confirm-${rider.id}"]`)).toBeVisible({
        timeout: 20_000,
      });
      expect(reserveDialog).toContain(rider.name);
      expect(reserveDialog).toContain('Start settlement');
      expect(reserveDialog).toContain('₹40');

      await expect
        .poll(
          async () => {
            const { data } = await supabase
              .from('rider_settlement_requests')
              .select('status, earnings_total, cash_amount')
              .eq('rider_id', rider.id)
              .maybeSingle();
            if (!data) return '';
            return `${data.status}|${Number(data.earnings_total)}|${Number(data.cash_amount)}`;
          },
          { timeout: 20_000 }
        )
        .toBe('pending|40|40');
      const { count: paymentCountBefore } = await supabase
        .from('rider_payments')
        .select('id', { count: 'exact', head: true })
        .eq('rider_id', rider.id);
      expect(paymentCountBefore ?? 0).toBe(0);

      // A second owner view sees the same pending reservation without a payment.
      await observerPage.goto('/admin/settlements');
      await expect(
        observerPage.getByRole('heading', { name: 'Rider Settlements' })
      ).toBeVisible();
      const observerRow = observerPage.locator('tr', { hasText: rider.name });
      await expect(observerRow).toBeVisible({ timeout: 20_000 });
      await expect(observerRow.locator(`[data-testid="pending-${rider.id}"]`)).toContainText(
        'Pending ₹40'
      );
      await expect(
        observerRow.locator(`[data-testid="pending-confirm-${rider.id}"]`)
      ).toBeVisible();

      // Rider view shows the pending reservation, not a paid record.
      await openRiderEarnings(riderPage);
      await expect(riderPage.locator('[data-testid="payout-status"]')).toContainText(
        'Pending settlement ₹40 — awaiting owner confirmation'
      );
      await expect(riderPage.locator('[data-testid="payout-pending-cash"]')).toContainText('₹40');
      await expect(riderPage.locator('[data-testid="payout-cash-paid"]')).toHaveCount(0);

      let confirmDialog = '';
      ownerPage.once('dialog', (dialog) => {
        confirmDialog = dialog.message();
        dialog.accept().catch(() => {});
      });
      await row.locator(`[data-testid="pending-confirm-${rider.id}"]`).click();

      await expect
        .poll(
          async () => {
            const { data: request } = await supabase
              .from('rider_settlement_requests')
              .select('status, cash_amount')
              .eq('rider_id', rider.id)
              .maybeSingle();
            const { data: payment } = await supabase
              .from('rider_payments')
              .select('amount')
              .eq('rider_id', rider.id)
              .maybeSingle();
            if (!request) return '';
            return `${request.status}|${Number(request.cash_amount)}|${
              payment ? Number(payment.amount) : 'none'
            }`;
          },
          { timeout: 20_000 }
        )
        .toBe('confirmed|40|40');
      expect(confirmDialog).toContain(rider.name);
      expect(confirmDialog).toContain('Confirm you paid ₹40');

      const { count: legacyCount } = await supabase
        .from('rider_settlements')
        .select('id', { count: 'exact', head: true })
        .eq('rider_id', rider.id);
      expect(legacyCount ?? 0).toBe(0);

      await expect(paid).toContainText('₹40', { timeout: 20_000 });
      await expect(balance).toContainText('₹0');
      await expect(row.locator(`[data-testid="settle-${rider.id}"]`)).toBeDisabled();
      await expect(row.locator(`[data-testid="outstanding-${rider.id}"]`)).toContainText('₹0');
      await expect(debt).toContainText('₹0');

      const { data: riderRow, error: riderError } = await supabase
        .from('riders')
        .select('total_settled, outstanding_penalty_debt')
        .eq('id', rider.id)
        .single();
      if (riderError || !riderRow) {
        throw new Error(
          `[e2e] Failed to read rider balances: ${riderError?.message ?? 'no row'}`
        );
      }
      expect(Number(riderRow.total_settled)).toBeCloseTo(40, 2);
      expect(Number(riderRow.outstanding_penalty_debt)).toBe(0);

      await openRiderEarnings(riderPage);
      await expect(riderPage.locator('[data-testid="payout-status"]')).toContainText('Settled');
      await expect(riderPage.locator('[data-testid="payout-cash-paid"]')).toContainText('₹40');
      await expect(riderPage.locator('[data-testid="final-payable"]')).toContainText('₹0');
      await expect(riderPage.locator('[data-testid="payment-history"]')).toContainText('₹40');
    } finally {
      await riderContext.close();
      await observerContext.close();
      await ownerContext.close();
    }
  });
});
