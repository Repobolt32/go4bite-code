import {
  createRider,
  getOrder,
  resolveRestaurantId,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { expect, newAdminContext, test } from './support/fixtures';

/**
 * #202 Owner Orders redesign targeted journey:
 * owner cancel, pending-return penalized handoff, single Rapido booking +
 * Drop Page link, and lazy read-only All Orders on seeded fixtures.
 */
test.describe('Owner Orders redesign journey (#185/#202)', () => {
  test('owner cancel, penalized handoff, Rapido toggle + Drop Page, and lazy read-only All Orders', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);

    const suffix = uniqueSuffix();
    const prefix = `E2E-ORS-${suffix}`;
    const restaurantId = await resolveRestaurantId();

    const rider = await createRider({
      name: `${prefix} Rider`,
      phone: uniquePhone('91'),
    });
    resources.riderIds.push(rider.id);

    // 1. Owner-cancel fixture: online paid order with no captured payment id,
    // so the cancel action flags requires_refund without calling Razorpay.
    const cancelPhone = uniquePhone('92');
    resources.customerPhones.push(cancelPhone);
    const cancelCustomer = `${prefix} Cancel`;
    const cancelOrderId = await seedOrder({
      customerName: cancelCustomer,
      phone: cancelPhone,
      orderStatus: 'preparing',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      totalAmount: 250,
      deliveryFee: 40,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      paidAt: new Date(Date.now() - 60_000).toISOString(),
    });
    resources.orderIds.push(cancelOrderId);

    // 2. Pending-return handoff fixture (Case 1 -> penalty -> Case 2 read-only).
    const handoffPhone = uniquePhone('93');
    resources.customerPhones.push(handoffPhone);
    const handoffCustomer = `${prefix} Handoff`;
    const handoffOrderId = await seedOrder({
      customerName: handoffCustomer,
      phone: handoffPhone,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      totalAmount: 240,
      deliveryFee: 40,
      cancellationStage: 3,
      cancellationRefundAmount: 200,
      riderId: rider.id,
      createdAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    resources.orderIds.push(handoffOrderId);
    {
      const { error: patchError } = await supabase
        .from('orders')
        .update({
          cancelled_by: 'customer',
          cancel_reason: `E2E handoff ${suffix}`,
        })
        .eq('id', handoffOrderId);
      if (patchError) throw new Error(`[e2e] patch handoff order: ${patchError.message}`);
      const { error: returnError } = await supabase.from('order_returns').insert({
        order_id: handoffOrderId,
        rider_id: rider.id,
        restaurant_id: restaurantId,
        status: 'pending',
        return_leg_earning: 24,
        created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      });
      if (returnError) throw new Error(`[e2e] seed pending return: ${returnError.message}`);
    }

    // 3. Rapido fixture: preparing, unassigned, not booked.
    const rapidoPhone = uniquePhone('94');
    resources.customerPhones.push(rapidoPhone);
    const rapidoCustomer = `${prefix} Rapido`;
    const rapidoOrderId = await seedOrder({
      customerName: rapidoCustomer,
      phone: rapidoPhone,
      orderStatus: 'preparing',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 180,
      deliveryFee: 30,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    resources.orderIds.push(rapidoOrderId);

    // 4. All Orders fixtures: one delivered (Auto-completed) + one settled COD cancelled.
    const deliveredPhone = uniquePhone('95');
    resources.customerPhones.push(deliveredPhone);
    const deliveredCustomer = `${prefix} Delivered`;
    const deliveredOrderId = await seedOrder({
      customerName: deliveredCustomer,
      phone: deliveredPhone,
      orderStatus: 'delivered',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 210,
      deliveryFee: 30,
      createdAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      deliveredAt: new Date(Date.now() - 90 * 60_000).toISOString(),
    });
    resources.orderIds.push(deliveredOrderId);
    {
      const { error } = await supabase
        .from('orders')
        .update({ auto_completed_at: new Date(Date.now() - 89 * 60_000).toISOString() })
        .eq('id', deliveredOrderId);
      if (error) throw new Error(`[e2e] patch auto_completed_at: ${error.message}`);
    }

    const settledPhone = uniquePhone('96');
    resources.customerPhones.push(settledPhone);
    const settledCustomer = `${prefix} Settled`;
    const settledOrderId = await seedOrder({
      customerName: settledCustomer,
      phone: settledPhone,
      orderStatus: 'cancelled',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 130,
      deliveryFee: 20,
      cancellationStage: 1,
      cancellationRefundAmount: 0,
      createdAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
    });
    resources.orderIds.push(settledOrderId);
    {
      const { error } = await supabase
        .from('orders')
        .update({
          cancelled_by: 'owner',
          cancel_reason: `E2E settled ${suffix}`,
        })
        .eq('id', settledOrderId);
      if (error) throw new Error(`[e2e] patch settled cancelled: ${error.message}`);
    }

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const allOrdersRequests: string[] = [];
    ownerPage.on('request', (req) => {
      if (req.method() !== 'GET') return;
      const url = req.url();
      if (!url.includes('/api/admin/orders')) return;
      if (new URL(url).searchParams.get('view') === 'all') {
        allOrdersRequests.push(url);
      }
    });

    try {
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(prefix)}`);
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      const activeCancelCard = ownerPage.locator('.glass-card', { hasText: cancelCustomer });
      const activeRapidoCard = ownerPage.locator('.glass-card', { hasText: rapidoCustomer });
      await expect(activeCancelCard).toBeVisible({ timeout: 20_000 });
      await expect(activeRapidoCard).toBeVisible({ timeout: 20_000 });

      // All Orders must not be fetched while the live Orders view is active.
      expect(allOrdersRequests).toHaveLength(0);

      // ---- Owner Cancel journey ----
      await activeCancelCard.getByTestId('owner-cancel-button').click();
      await activeCancelCard
        .getByTestId('owner-cancel-reason')
        .fill('Out of stock for this item');
      await activeCancelCard.getByTestId('owner-cancel-confirm').click();
      await expect(activeCancelCard).toHaveCount(0, { timeout: 20_000 });

      await expect
        .poll(async () => {
          const row = await getOrder(cancelOrderId);
          return {
            status: row.order_status,
            by: row.cancelled_by,
            reason: row.cancel_reason,
            refund: Number(row.cancellation_refund_amount),
            payment: row.payment_status,
          };
        }, { timeout: 20_000 })
        .toEqual({
          status: 'cancelled',
          by: 'owner',
          reason: 'Out of stock for this item',
          refund: 250,
          payment: 'requires_refund',
        });

      // Cancelled orders live on their own tab, not under Current Orders.
      await expect(ownerPage.locator('#cancelled-orders-section')).toHaveCount(0);
      await ownerPage.getByRole('tab', { name: 'Cancelled', exact: true }).click();
      await expect(ownerPage).toHaveURL(/view=cancelled/);
      await expect(
        ownerPage.getByRole('heading', { name: 'Current Orders', exact: true }),
      ).toHaveCount(0);

      const cancelledCancelCard = ownerPage.locator(
        `[data-testid="cancelled-order-card"][data-order-id="${cancelOrderId}"]`,
      );
      await expect(cancelledCancelCard).toBeVisible({ timeout: 20_000 });
      await expect(cancelledCancelCard).toHaveAttribute('data-case', '2');
      await expect(cancelledCancelCard.getByTestId('cancelled-status-pill')).toHaveText('CANCELLED');
      await expect(cancelledCancelCard.getByTestId('cancelled-refund-footer')).toContainText(
        'REFUND : QUEUED (₹250) • Paid online',
      );

      // ---- Pending-return penalized handoff journey ----
      const handoffCard = ownerPage.locator(
        `[data-testid="cancelled-order-card"][data-order-id="${handoffOrderId}"]`,
      );
      await expect(handoffCard).toBeVisible({ timeout: 20_000 });
      await expect(handoffCard).toHaveAttribute('data-case', '1');
      await handoffCard.getByRole('button', { name: 'Confirm with penalty' }).click();
      const penaltyPanel = handoffCard.getByTestId('penalty-panel');
      await expect(penaltyPanel).toBeVisible();
      await expect(penaltyPanel).toContainText('100% Penalty — ₹200');
      await penaltyPanel.getByLabel('Penalty reason').fill('Items damaged on return');
      await penaltyPanel
        .getByRole('button', { name: 'Confirm with 100% Penalty (₹200)' })
        .click();

      await expect(handoffCard).toHaveAttribute('data-case', '2', { timeout: 20_000 });
      await expect(handoffCard.getByTestId('cancelled-handoff-controls')).toHaveCount(0);
      await expect(handoffCard.getByTestId('cancelled-status-pill')).toHaveText('CANCELLED');
      await expect(handoffCard.getByTestId('cancelled-refund-footer')).toContainText(
        'REFUND : QUEUED (₹200) • Paid online',
      );

      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('order_returns')
            .select('status, confirmed_by, penalty_amount, penalty_reason')
            .eq('order_id', handoffOrderId)
            .single();
          return data
            ? {
                status: data.status as string,
                by: data.confirmed_by as string | null,
                penalty: Number(data.penalty_amount ?? 0),
                reason: data.penalty_reason as string | null,
              }
            : null;
        }, { timeout: 20_000 })
        .toEqual({
          status: 'returned',
          by: 'owner',
          penalty: 200,
          reason: 'Items damaged on return',
        });

      // ---- Single Rapido control: open panel -> Booked -> in-panel Unbook ----
      await ownerPage.getByRole('tab', { name: 'Orders', exact: true }).click();
      await expect(
        ownerPage.getByRole('heading', { name: 'Current Orders', exact: true }),
      ).toBeVisible();
      await expect(ownerPage.locator('#cancelled-orders-section')).toHaveCount(0);
      await expect(activeRapidoCard).toBeVisible({ timeout: 20_000 });
      const rapidoControl = activeRapidoCard.getByTestId('rapido-control');
      await expect(rapidoControl.getByRole('button', { name: 'Rapido', exact: true })).toBeVisible();
      await rapidoControl.getByRole('button', { name: 'Rapido', exact: true }).click();

      const rapidoPanel = activeRapidoCard.getByTestId('rapido-panel');
      await expect(rapidoPanel).toBeVisible({ timeout: 20_000 });
      await expect(rapidoPanel.getByTestId('rapido-drop-qr')).toBeVisible({ timeout: 20_000 });
      await expect(rapidoPanel.getByTestId('rapido-get-address')).toHaveCount(0);

      // Opening does not book the order yet.
      {
        const { data } = await supabase
          .from('orders')
          .select('rapido_booked_at')
          .eq('id', rapidoOrderId)
          .single();
        expect(data?.rapido_booked_at ?? null).toBeNull();
      }

      await rapidoPanel.getByRole('button', { name: 'Booked', exact: true }).click();
      await expect(rapidoControl.getByRole('button', { name: 'Booked', exact: true })).toBeVisible({
        timeout: 20_000,
      });
      await expect(rapidoPanel.getByTestId('rapido-booked-badge')).toBeVisible();

      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('orders')
            .select('rapido_booked_at')
            .eq('id', rapidoOrderId)
            .single();
          return data?.rapido_booked_at ?? null;
        }, { timeout: 20_000 })
        .not.toBeNull();

      await rapidoPanel.getByRole('button', { name: 'Unbook', exact: true }).click();
      await expect(rapidoControl.getByRole('button', { name: 'Rapido', exact: true })).toBeVisible({
        timeout: 20_000,
      });
      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('orders')
            .select('rapido_booked_at')
            .eq('id', rapidoOrderId)
            .single();
          return data?.rapido_booked_at ?? null;
        }, { timeout: 20_000 })
        .toBeNull();

      // ---- Lazy read-only All Orders journey ----
      expect(allOrdersRequests).toHaveLength(0);
      await ownerPage.getByRole('tab', { name: 'All Orders', exact: true }).click();
      await expect(ownerPage).toHaveURL(/view=all/);
      await expect(ownerPage.getByTestId('all-orders-section')).toBeVisible();
      await expect
        .poll(() => allOrdersRequests.length, { timeout: 20_000 })
        .toBeGreaterThanOrEqual(1);

      const deliveredRow = ownerPage.locator(
        `[data-testid="all-orders-row"][data-order-id="${deliveredOrderId}"]`,
      );
      const settledRow = ownerPage.locator(
        `[data-testid="all-orders-row"][data-order-id="${settledOrderId}"]`,
      );
      await expect(deliveredRow).toBeVisible({ timeout: 20_000 });
      await expect(settledRow).toBeVisible({ timeout: 20_000 });
      await expect(deliveredRow).toContainText(deliveredCustomer);
      await expect(deliveredRow.getByTestId('auto-completed-badge')).toHaveText('Auto-completed');
      await expect(settledRow).toContainText(settledCustomer);
      await expect(settledRow.getByTestId('all-orders-refund-line')).toContainText(
        'NO REFUND DUE (COD)',
      );

      // All Orders is read-only: no action controls anywhere in its rows.
      await expect(
        ownerPage.locator('[data-testid="all-orders-section"] [data-testid="all-orders-row"] button'),
      ).toHaveCount(0);
      await expect(ownerPage.getByTestId('all-orders-section').getByRole('button', {
        name: /Cancel|Accept|Dispatch|Override|Deliver|Print/i,
      })).toHaveCount(0);
    } finally {
      await ownerContext.close();
    }
  });
});
