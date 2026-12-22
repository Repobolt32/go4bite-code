import {
  resolveRestaurantId,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import { expect, newAdminContext, test } from './support/fixtures';

test.describe('Completed orders view: status-scoped read, Auto-completed label, and ?q= search', () => {
  test('shows delivered orders outside the 50-newest live window with Auto-completed badge and server-side ?q= search', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const sharedPhone = uniquePhone('97');
    resources.customerPhones.push(sharedPhone);

    const restaurantId = await resolveRestaurantId();
    const targetAutoFriendlyId = `E2E-COMP-AUTO-${suffix}`;
    const targetAutoCustomer = `E2E Completed Auto ${suffix}`;
    const targetManualFriendlyId = `E2E-COMP-MAN-${suffix}`;
    const targetManualCustomer = `E2E Completed Manual ${suffix}`;
    const nowMs = Date.now();
    const autoDeliveredAt = new Date(nowMs - 48 * 60 * 60 * 1000).toISOString();
    const manualDeliveredAt = new Date(nowMs - 47 * 60 * 60 * 1000).toISOString();

    const rowsToSeed = [
      {
        restaurant_id: restaurantId,
        friendly_id: targetAutoFriendlyId,
        customer_name: targetAutoCustomer,
        customer_phone: sharedPhone,
        delivery_address: '14 Completed Lane, Test City',
        items: [{ id: 'e2e-comp-auto', name: 'Masala Dosa', price: 200, quantity: 1 }],
        total_amount: 240,
        delivery_fee: 40,
        discount_amount: 0,
        tax_amount: 0,
        distance_km: 2,
        lat: e2eEnv.restoLat,
        lng: e2eEnv.restoLng,
        payment_method: 'online',
        payment_status: 'paid',
        order_status: 'delivered',
        delivered_at: autoDeliveredAt,
        auto_completed_at: autoDeliveredAt,
        delivery_code_required: false,
        created_at: autoDeliveredAt,
      },
      {
        restaurant_id: restaurantId,
        friendly_id: targetManualFriendlyId,
        customer_name: targetManualCustomer,
        customer_phone: sharedPhone,
        delivery_address: '18 Completed Lane, Test City',
        items: [{ id: 'e2e-comp-man', name: 'Idli', price: 150, quantity: 1 }],
        total_amount: 180,
        delivery_fee: 30,
        discount_amount: 0,
        tax_amount: 0,
        distance_km: 1.5,
        lat: e2eEnv.restoLat,
        lng: e2eEnv.restoLng,
        payment_method: 'cod',
        payment_status: 'pending',
        order_status: 'delivered',
        delivered_at: manualDeliveredAt,
        auto_completed_at: null,
        manual_dispatch: true,
        delivery_code_required: false,
        created_at: manualDeliveredAt,
      },
      ...Array.from({ length: 51 }, (_, idx) => ({
        restaurant_id: restaurantId,
        friendly_id: `E2E-COMP-PAD-${suffix}-${idx + 1}`,
        customer_name: `E2E Comp Pad ${suffix} ${idx + 1}`,
        customer_phone: sharedPhone,
        delivery_address: '10 Padding Ave, Test City',
        items: [{ id: 'e2e-comp-pad', name: 'Vada', price: 100, quantity: 1 }],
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
        cancel_reason: 'E2E completed-view padding row',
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
        `[e2e] Failed to seed completed orders fixture: ${seedError?.message ?? 'no rows'}`,
      );
    }

    const seededIds = inserted.map((r) => r.id as string);
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();

    try {
      // 1. Switch from default Orders view -> Completed tab (client fetch path).
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await ownerPage.getByRole('tab', { name: 'Completed', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/orders\?view=completed$/);
      await expect(ownerPage.getByTestId('completed-orders-section')).toBeVisible();

      const autoRow = ownerPage.locator(
        `[data-testid="completed-order-row"][data-friendly-id="${targetAutoFriendlyId}"]`,
      );
      const manualRow = ownerPage.locator(
        `[data-testid="completed-order-row"][data-friendly-id="${targetManualFriendlyId}"]`,
      );

      await expect(autoRow).toBeVisible();
      await expect(autoRow).toContainText(targetAutoCustomer);
      await expect(autoRow.getByTestId('auto-completed-badge')).toHaveText('Auto-completed');

      await expect(manualRow).toBeVisible();
      await expect(manualRow).toContainText(targetManualCustomer);
      await expect(manualRow.getByTestId('auto-completed-badge')).toHaveCount(0);

      // 2. Direct SSR load with ?view=completed&q=... server-side search.
      await ownerPage.goto(
        `/admin/orders?view=completed&q=${encodeURIComponent(targetAutoFriendlyId)}`,
      );
      await expect(ownerPage.getByTestId('completed-orders-section')).toBeVisible();
      await expect(autoRow).toBeVisible();
      await expect(manualRow).toHaveCount(0);
    } finally {
      await ownerContext.close();
      await supabase.from('orders').delete().in('id', seededIds);
    }
  });
});
