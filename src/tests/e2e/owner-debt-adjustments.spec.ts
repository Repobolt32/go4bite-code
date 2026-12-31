import type { Page } from '@playwright/test';
import {
  createRider,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import {
  expect,
  newAdminContext,
  newRiderContext,
  test,
} from './support/fixtures';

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

test.describe('Owner debt adjustments across owner and rider views', () => {
  test('repayment/waiver clear debt, restore eligibility while overdue return remains, and correction is reflected in both views', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const phone = uniquePhone('92');
    const customerName = `E2E Debt ${suffix}`;
    resources.customerPhones.push(phone);

    const rider = await createRider({
      name: `E2E Debt Rider ${suffix}`,
      phone: uniquePhone('93'),
      isOnline: true,
    });
    resources.riderIds.push(rider.id);

    const { error: debtError } = await supabase
      .from('riders')
      .update({ outstanding_penalty_debt: 328 })
      .eq('id', rider.id);
    expect(debtError).toBeNull();

    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: rider.id,
      riderEarning: 0,
      cancellationStage: 3,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    resources.orderIds.push(orderId);
    const { error: returnError } = await supabase.from('order_returns').insert({
      order_id: orderId,
      rider_id: rider.id,
      status: 'pending',
      return_leg_earning: 0,
      penalty_amount: 0,
      created_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    });
    expect(returnError).toBeNull();

    const ownerContext = await newAdminContext(browser);
    const riderContext = await newRiderContext(browser, rider);
    const ownerPage = await ownerContext.newPage();
    const riderPage = await riderContext.newPage();

    try {
      // Debt blocks the rider while the overdue return restriction is also present.
      await riderPage.goto('/rider/dashboard');
      const banner = riderPage.getByTestId('profile-lock-banner');
      await expect(banner).toBeVisible({ timeout: 30_000 });
      await expect(banner).toContainText('outstanding penalty debt of ₹328');

      await ownerPage.goto('/admin/settlements');
      await expect(ownerPage.getByRole('heading', { name: 'Rider Settlements' })).toBeVisible();
      await ownerPage.getByTestId(`manage-debt-${rider.id}`).click();
      await expect(ownerPage.getByTestId('debt-panel')).toBeVisible();
      await expect(ownerPage.getByTestId('debt-balance')).toHaveText('₹328.00');

      // Repayment ₹100 then waiver ₹228 clear the debt.
      await ownerPage.getByTestId('debt-action-repayment').click();
      await ownerPage.getByTestId('debt-amount').fill('100');
      await ownerPage.getByTestId('debt-note').fill('Cash received');
      await ownerPage.getByTestId('debt-submit').click();
      await expect(ownerPage.getByTestId('debt-balance')).toHaveText('₹228.00');

      await ownerPage.getByTestId('debt-action-waiver').click();
      await ownerPage.getByTestId('debt-amount').fill('228');
      await ownerPage.getByTestId('debt-reason').fill('Owner goodwill waiver');
      await ownerPage.getByTestId('debt-submit').click();
      await expect(ownerPage.getByTestId('debt-balance')).toHaveText('₹0.00');

      const ownerRepayment = ownerPage.getByTestId('debt-movement-repayment');
      await expect(ownerRepayment).toContainText('Cash received');
      await expect(ownerRepayment).toContainText('Balance ₹228.00');
      const ownerWaiver = ownerPage.getByTestId('debt-movement-waiver');
      await expect(ownerWaiver).toContainText('Owner goodwill waiver');
      await expect(ownerWaiver).toContainText('Balance ₹0.00');

      // Debt lock is lifted; the overdue return restriction still blocks offers.
      await riderPage.goto('/rider/dashboard');
      const unlockedBanner = riderPage.getByTestId('profile-lock-banner');
      await expect(unlockedBanner).toBeVisible({ timeout: 30_000 });
      await expect(unlockedBanner).toContainText('overdue food-return handback');
      await expect(unlockedBanner).not.toContainText('outstanding penalty debt');

      // Rider payout view agrees on balance and read-only history.
      await openRiderEarnings(riderPage);
      await expect(riderPage.getByTestId('payout-debt-absorbed')).toContainText('₹0');
      await expect(riderPage.getByTestId('debt-history-balance')).toHaveText('₹0.00');
      const riderRepayment = riderPage.getByTestId('debt-movement-repayment');
      await expect(riderRepayment).toContainText('Cash received');
      await expect(riderRepayment).toContainText('Balance ₹228.00');
      const riderWaiver = riderPage.getByTestId('debt-movement-waiver');
      await expect(riderWaiver).toContainText('Owner goodwill waiver');
      await expect(riderWaiver).toContainText('Balance ₹0.00');
      await expect(riderPage.getByTestId('debt-action-repayment')).toHaveCount(0);

      // Owner correction increases debt, linked to the original repayment entry.
      await ownerPage.getByTestId('debt-action-correction').click();
      await ownerPage.getByTestId('debt-amount').fill('40');
      await ownerPage.getByTestId('debt-reason').fill('Additional penalty confirmed');
      const repaymentOption = ownerPage
        .locator('[data-testid="debt-reference-select"] option')
        .filter({ hasText: 'Repayment' })
        .first();
      const optionValue = await repaymentOption.getAttribute('value');
      expect(optionValue).toBeTruthy();
      await ownerPage.getByTestId('debt-reference-select').selectOption(optionValue!);
      await ownerPage.getByTestId('debt-submit').click();
      await expect(ownerPage.getByTestId('debt-balance')).toHaveText('₹40.00');
      const ownerCorrection = ownerPage.getByTestId('debt-movement-correction');
      await expect(ownerCorrection).toContainText('Additional penalty confirmed');
      await expect(ownerCorrection).toContainText('Balance ₹40.00');
      await expect(ownerCorrection).toContainText('Corrects Repayment ₹100.00');

      // Correction appears in the rider view with the same balance and link.
      await openRiderEarnings(riderPage);
      await expect(riderPage.getByTestId('payout-debt-absorbed')).toContainText('₹40');
      await expect(riderPage.getByTestId('debt-history-balance')).toHaveText('₹40.00');
      const riderCorrection = riderPage.getByTestId('debt-movement-correction');
      await expect(riderCorrection).toContainText('Correction');
      await expect(riderCorrection).toContainText('Additional penalty confirmed');
      await expect(riderCorrection).toContainText('Balance ₹40.00');
      await expect(riderCorrection).toContainText('Corrects Repayment ₹100.00');
    } finally {
      await ownerContext.close();
      await riderContext.close();
    }
  });
});
