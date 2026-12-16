import { createRider, uniquePhone, uniqueSuffix } from './support/db';
import { e2eEnv } from './support/env';
import { expect, test } from './support/fixtures';

test.describe('Owner and rider authentication @smoke', () => {
  test('admin login form unlocks the owner dashboard; anonymous visitors are redirected', async ({
    page,
  }) => {
    await page.goto('/admin/orders');
    await expect(page).toHaveURL(/\/admin\/login$/);

    await page.locator('#admin-password').fill(e2eEnv.adminPassword);
    await page.getByRole('button', { name: /Unlock Dashboard/i }).click();

    await expect(page).toHaveURL(/\/admin\/orders$/);
    await expect(page.getByText('Owner Dashboard')).toBeVisible();
  });

  test('rider logs in with a real account and the terminal loads', async ({
    page,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const rider = await createRider({
      name: `E2E Rider ${suffix}`,
      phone: uniquePhone('97'),
    });
    resources.riderIds.push(rider.id);

    await page.goto('/rider/login');
    await page.locator('#rider-phone').fill(rider.phone);
    await page.locator('#rider-password').fill(rider.password);
    await page.getByRole('button', { name: 'Login', exact: true }).click();

    await expect(page).toHaveURL(/\/rider\/dashboard$/);
    await expect(page.getByText('Terminal', { exact: true })).toBeVisible();
  });
});
