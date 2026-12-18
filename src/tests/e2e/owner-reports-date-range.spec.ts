import { expect, newAdminContext, test } from './support/fixtures';

function getIstYearMonthDay(offsetMonths = 0): { year: number; month: number; day: number } {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + offsetMonths, 1));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: offsetMonths === 0 ? ist.getUTCDate() : 28,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

test.describe('Owner reports date-range navigation (#126)', () => {
  test('renders 7-day default, picks range via calendar popover, preserves on reload/back, and falls back on invalid URL', async ({
    browser,
  }) => {
    const ownerContext = await newAdminContext(browser);
    const page = await ownerContext.newPage();

    const pageErrors: string[] = [];
    const failedResponses: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (res.status() >= 400 && pathname !== '/api/health') {
        failedResponses.push(`${res.status()} ${pathname}`);
      }
    });

    try {
      await page.goto('/admin/reports');
      await expect(page.getByRole('heading', { name: 'Reports' })).toBeVisible();

      const trigger = page.getByTestId('report-range-trigger');
      await expect(trigger).toBeVisible();

      const rows = page.locator('table tbody tr');
      await expect(rows).toHaveCount(7);

      const current = getIstYearMonthDay(0);
      const target = current.day >= 3 ? current : getIstYearMonthDay(-1);
      const startIso = `${target.year}-${pad2(target.month)}-01`;
      const endIso = `${target.year}-${pad2(target.month)}-02`;

      await trigger.click();
      const dialog = page.getByRole('dialog', { name: 'Select report date range' });
      await expect(dialog).toBeVisible();

      if (current.day < 3) {
        await dialog.getByRole('button', { name: /Previous Month/i }).click();
      }

      await dialog.locator(`[data-day="${startIso}"] button`).click();
      await dialog.locator(`[data-day="${endIso}"] button`).click();

      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(new RegExp(`/admin/reports\\?start=${startIso}&end=${endIso}$`));
      await expect(rows).toHaveCount(2);

      // Refresh preserves selected range
      await page.reload();
      await expect(page).toHaveURL(new RegExp(`/admin/reports\\?start=${startIso}&end=${endIso}$`));
      await expect(rows).toHaveCount(2);

      // Browser Back returns to default 7-day range
      await page.goBack();
      await expect(page).toHaveURL(/\/admin\/reports$/);
      await expect(rows).toHaveCount(7);

      // Malformed / future URL falls back cleanly without error state
      await page.goto('/admin/reports?start=not-a-date&end=2099-01-01');
      await expect(page.getByRole('heading', { name: 'Reports' })).toBeVisible();
      await expect(page.getByText('Could not load reports')).toHaveCount(0);
      await expect(rows).toHaveCount(7);

      expect(pageErrors).toEqual([]);
      expect(failedResponses).toEqual([]);
    } finally {
      await ownerContext.close();
    }
  });
});
