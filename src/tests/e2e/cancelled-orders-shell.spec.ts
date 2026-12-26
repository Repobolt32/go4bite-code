import {
  resolveRestaurantId,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import { expect, newAdminContext, test } from './support/fixtures';

test.describe('Orders page shell, redirect, and out-of-page cancelled deep links', () => {
  test('/admin/cancelled-orders redirects to /admin/orders?view=cancelled showing the Cancelled tab only', async ({
    browser,
  }) => {
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();

    try {
      await ownerPage.goto('/admin/cancelled-orders');
      await expect(ownerPage).toHaveURL(/\/admin\/orders\?view=cancelled$/);
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      // Single Orders nav link; retired Cancelled Orders nav link.
      await expect(
        ownerPage.getByRole('link', { name: 'Orders', exact: true }),
      ).toHaveCount(1);
      await expect(
        ownerPage.getByRole('link', { name: 'Cancelled Orders', exact: true }),
      ).toHaveCount(0);

      // Pill tabs: Orders | Cancelled | All Orders, with Cancelled active.
      const tabs = ownerPage.getByRole('tablist', { name: 'Orders views' }).getByRole('tab');
      await expect(tabs).toHaveText(['Orders', 'Cancelled', 'All Orders']);
      await expect(
        ownerPage.getByRole('tab', { name: 'Cancelled', exact: true }),
      ).toHaveAttribute('aria-selected', 'true');

      // Cancelled view only: no Current Orders or Dispatched Orders stacked above it.
      await expect(ownerPage.locator('#cancelled-orders-section')).toBeVisible();
      await expect(
        ownerPage.getByRole('heading', { name: /Cancelled \(\d+\)/ }),
      ).toBeVisible();
      await expect(ownerPage.locator('#current-orders-section')).toHaveCount(0);
      await expect(
        ownerPage.getByRole('heading', { name: 'Current Orders', exact: true }),
      ).toHaveCount(0);
      await expect(
        ownerPage.getByRole('heading', { name: /Dispatched Orders/ }),
      ).toHaveCount(0);
      await expect(ownerPage.locator('#dispatched-orders-section')).toHaveCount(0);

      // Orders tab shows Current Orders only.
      await ownerPage.getByRole('tab', { name: 'Orders', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/orders$/);
      await expect(
        ownerPage.getByRole('heading', { name: 'Current Orders', exact: true }),
      ).toBeVisible();
      await expect(ownerPage.locator('#cancelled-orders-section')).toHaveCount(0);

      // Cancelled tab remains addressable at ?view=cancelled.
      await ownerPage.getByRole('tab', { name: 'Cancelled', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/orders\?view=cancelled$/);
      await expect(ownerPage.locator('#cancelled-orders-section')).toBeVisible();
      await expect(ownerPage.locator('#current-orders-section')).toHaveCount(0);

      // All Orders remains its own lazy tab/view.
      await ownerPage.getByRole('tab', { name: 'All Orders', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/orders\?view=all$/);
      await expect(
        ownerPage.getByTestId('all-orders-section'),
      ).toBeVisible();
      await expect(ownerPage.locator('#current-orders-section')).toHaveCount(0);
      await expect(ownerPage.locator('#cancelled-orders-section')).toHaveCount(0);

      await ownerPage.getByRole('tab', { name: 'Orders', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/orders$/);
      await expect(
        ownerPage.getByRole('heading', { name: 'Current Orders', exact: true }),
      ).toBeVisible();
    } finally {
      await ownerContext.close();
    }
  });

  test('deep-link ?view=cancelled&order=<friendly_id> resolves, highlights, and opens a cancelled order outside page 1', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const sharedPhone = uniquePhone('97');
    resources.customerPhones.push(sharedPhone);

    const restaurantId = await resolveRestaurantId();
    const targetFriendlyId = `E2E-DEEP-${suffix}`;
    const targetCustomerName = `E2E Deep Target ${suffix}`;
    const nowMs = Date.now();

    const rowsToSeed = [
      {
        restaurant_id: restaurantId,
        friendly_id: targetFriendlyId,
        customer_name: targetCustomerName,
        customer_phone: sharedPhone,
        delivery_address: '42 Deep Link Lane, Test City',
        items: [{ id: 'e2e-deep-item', name: 'Masala Dosa', price: 200, quantity: 1 }],
        total_amount: 240,
        delivery_fee: 40,
        discount_amount: 0,
        tax_amount: 0,
        distance_km: 2,
        lat: e2eEnv.restoLat,
        lng: e2eEnv.restoLng,
        payment_method: 'online',
        payment_status: 'requires_refund',
        order_status: 'cancelled',
        cancelled_by: 'customer',
        cancel_reason: 'E2E deep link out-of-page verification',
        cancellation_stage: 1,
        cancellation_refund_amount: 240,
        delivery_code_required: false,
        created_at: new Date(nowMs - 48 * 60 * 60 * 1000).toISOString(),
      },
      ...Array.from({ length: 51 }, (_, idx) => ({
        restaurant_id: restaurantId,
        friendly_id: `E2E-PAD-${suffix}-${idx + 1}`,
        customer_name: `E2E Pad ${suffix} ${idx + 1}`,
        customer_phone: sharedPhone,
        delivery_address: '10 Padding Ave, Test City',
        items: [{ id: 'e2e-pad-item', name: 'Idli', price: 100, quantity: 1 }],
        total_amount: 120,
        delivery_fee: 20,
        discount_amount: 0,
        tax_amount: 0,
        distance_km: 1,
        lat: e2eEnv.restoLat,
        lng: e2eEnv.restoLng,
        payment_method: 'cod',
        payment_status: 'pending',
        order_status: 'cancelled',
        cancelled_by: 'owner',
        cancel_reason: 'E2E padding row',
        cancellation_stage: 1,
        cancellation_refund_amount: 0,
        delivery_code_required: false,
        created_at: new Date(nowMs - (idx + 1) * 5_000).toISOString(),
      })),
    ];

    const { data: inserted, error: seedError } = await supabase
      .from('orders')
      .insert(rowsToSeed)
      .select('id, friendly_id');

    if (seedError || !inserted) {
      throw new Error(
        `[e2e] Failed to seed deep-link cancelled orders: ${seedError?.message ?? 'no rows'}`,
      );
    }

    const seededIds = inserted.map((r) => r.id as string);
    const targetRow = inserted.find((r) => r.friendly_id === targetFriendlyId);
    if (!targetRow) {
      throw new Error('[e2e] Target seeded order ID missing from insert response');
    }

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();

    try {
      await ownerPage.goto(
        `/admin/orders?view=cancelled&order=${encodeURIComponent(targetFriendlyId)}`,
      );
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await expect(
        ownerPage.getByRole('tab', { name: 'Cancelled', exact: true }),
      ).toHaveAttribute('aria-selected', 'true');
      await expect(ownerPage.locator('#current-orders-section')).toHaveCount(0);

      const highlightedCard = ownerPage.locator(
        '[data-testid="cancelled-order-card"][data-highlighted="true"]',
      );
      await expect(highlightedCard).toBeVisible();
      await expect(highlightedCard).toHaveAttribute('data-order-id', targetRow.id as string);
      await expect(highlightedCard).toContainText(targetCustomerName);
      await expect(
        highlightedCard.getByRole('button', { name: /Order details/ }),
      ).toHaveAttribute('aria-expanded', 'true');
      await expect(
        highlightedCard.getByRole('button', { name: /Cancel Source & Reason/ }),
      ).toHaveAttribute('aria-expanded', 'true');
    } finally {
      await ownerContext.close();
      await supabase.from('orders').delete().in('id', seededIds);
    }
  });
});

