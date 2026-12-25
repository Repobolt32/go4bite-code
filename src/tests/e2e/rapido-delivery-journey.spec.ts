import {
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { signCustomerSession } from './support/auth';
import { e2eEnv } from './support/env';
import { expect, newAdminContext, newRoleContext, test } from './support/fixtures';

test.describe('Rapido booked flow + customer OFD tracker journey', () => {
  test('owner books via panel, marks ready, dispatches, customer views Rapido OFD mobile tracker, owner marks delivered', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);

    const suffix = uniqueSuffix();
    const prefix = `E2E-RPD-${suffix}`;
    const phone = uniquePhone('94');
    resources.customerPhones.push(phone);
    const customerName = `${prefix} Customer`;

    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'preparing',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      totalAmount: 420,
      deliveryFee: 30,
      lat: 24.79,
      lng: 85.01,
      createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      paidAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    });
    resources.orderIds.push(orderId);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    await ownerPage.setViewportSize({ width: 1440, height: 900 });

    const customerContext = await newRoleContext(browser, { baseURL: e2eEnv.baseURL });
    await customerContext.addCookies([
      {
        name: 'customer_session',
        value: await signCustomerSession(phone, [orderId]),
        url: e2eEnv.baseURL,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    const customerPage = await customerContext.newPage();
    await customerPage.setViewportSize({ width: 390, height: 844 });
    const customerConsoleErrors: string[] = [];
    customerPage.on('console', (msg) => {
      if (msg.type() === 'error') customerConsoleErrors.push(msg.text());
    });

    try {
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(prefix)}`);
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });

      // 1. Open Rapido panel -> DB flag still null, card stays red
      await card.getByTestId('rapido-control').getByRole('button', { name: 'Rapido', exact: true }).click();
      const panel = card.getByTestId('rapido-panel');
      await expect(panel).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByTestId('rapido-drop-qr')).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByTestId('rapido-get-address')).toHaveCount(0);

      const header = card.getByTestId('order-card-header');
      await expect(header).toHaveCSS('background-color', 'rgb(214, 72, 71)');
      {
        const { data } = await supabase
          .from('orders')
          .select('rapido_booked_at')
          .eq('id', orderId)
          .single();
        expect(data?.rapido_booked_at ?? null).toBeNull();
      }

      // 2. Click Booked -> DB flag set, green PREPARING · RAPIDO, Rapido booked strip, gated Dispatched, KOT & Food Is Ready intact
      await panel.getByRole('button', { name: 'Booked', exact: true }).click();
      await expect(header).toHaveCSS('background-color', 'rgb(51, 139, 89)', { timeout: 20_000 });
      await expect(card.getByTestId('order-status-pill')).toHaveText('PREPARING · RAPIDO');
      await expect(card.getByRole('button', { name: /Rapido booked/i })).toBeVisible();
      await expect(panel.getByTestId('rapido-booked-badge')).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Dispatched', exact: true })).toBeDisabled();
      await expect(panel.getByText('Mark Food Is Ready first')).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Unbook', exact: true })).toBeVisible();
      await expect(card.getByRole('button', { name: /^Unable to fulfil$/i })).toBeVisible();
      await expect(card.getByRole('button', { name: /^Food Is Ready$/i })).toBeVisible();

      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('orders')
            .select('rapido_booked_at')
            .eq('id', orderId)
            .single();
          return data?.rapido_booked_at ?? null;
        }, { timeout: 20_000 })
        .not.toBeNull();

      // 3. Click Food Is Ready -> DB ready, READY · RAPIDO, Dispatched enabled immediately, footer Dispatch hidden
      await card.getByRole('button', { name: /^Food Is Ready$/i }).click();
      await expect(card.getByTestId('order-status-pill')).toHaveText('READY · RAPIDO', {
        timeout: 20_000,
      });
      await expect(panel.getByRole('button', { name: 'Dispatched', exact: true })).toBeEnabled();
      await expect(card.getByRole('button', { name: /^Unable to fulfil$/i })).toBeVisible();
      await expect(card.getByRole('button', { name: 'Dispatch', exact: true })).toHaveCount(0);

      // 4. Click Dispatched -> DB OFD, blue card, Dispatch + Rapido chips, Rapido • Out for Delivery, Delivered active, no Override, panel gone
      await panel.getByRole('button', { name: 'Dispatched', exact: true }).click();
      await expect(header).toHaveCSS('background-color', 'rgb(37, 99, 235)', { timeout: 20_000 });
      await expect(header).toContainText('Dispatch');
      await expect(header).toContainText('Rapido');
      await expect(card.getByTestId('ofd-rider-status')).toContainText('Rapido • Out for Delivery');
      await expect(card.getByRole('button', { name: /^Delivered$/i })).toBeEnabled();
      await expect(card.getByRole('button', { name: /^Override$/i })).toHaveCount(0);
      await expect(card.getByTestId('rapido-panel')).toHaveCount(0);

      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('orders')
            .select('order_status')
            .eq('id', orderId)
            .single();
          return data?.order_status ?? null;
        }, { timeout: 20_000 })
        .toBe('out_for_delivery');

      // 5. Customer mobile tracker (390x844)
      await customerPage.goto(`/track/order/${orderId}`);
      await expect(customerPage.getByTestId('order-status-heading')).toContainText(
        /out for delivery/i,
        { timeout: 20_000 },
      );

      const rapidoCard = customerPage.getByTestId('rapido-delivery-card');
      await expect(rapidoCard).toBeVisible();
      await expect(rapidoCard).toContainText('DELIVERY PARTNER');
      await expect(rapidoCard).toContainText('Arriving via Rapido');
      await expect(rapidoCard).toContainText('Your order is coming by Rapido.');
      await expect(rapidoCard).toContainText(
        'Check your SMS from Rapido for the tracking link and delivery OTP. Share the OTP only after you receive the parcel.',
      );

      // No map, ETA, stepper, code, rider
      await expect(customerPage.getByTestId('show-map-button')).toHaveCount(0);
      await expect(customerPage.getByTestId('floating-cancel-button')).toHaveCount(0);
      await expect(customerPage.getByTestId('compact-stage-progress')).toHaveCount(0);
      await expect(customerPage.locator('[data-testid^="tracker-step-"]')).toHaveCount(0);
      await expect(customerPage.getByTestId('delivery-handover-code-card')).toHaveCount(0);
      await expect(customerPage.getByText(/Call Rider/i)).toHaveCount(0);

      const scene = customerPage.getByTestId('rapido-road-scene');
      await expect(scene).toBeVisible();
      await expect(scene).toHaveAttribute('aria-hidden', 'true');
      expect(await scene.textContent()).toBe('');

      // Cancel block + Call Restaurant + Back link
      await expect(customerPage.getByText('Need to cancel?')).toBeVisible();
      await expect(
        customerPage.getByText(
          'Your order is out for delivery with Rapido. Cancelling may retain the delivery fee and food GST.',
        ),
      ).toBeVisible();
      await expect(customerPage.getByRole('button', { name: /^Cancel order$/i })).toBeVisible();
      await expect(customerPage.getByRole('link', { name: /Call Restaurant/i })).toBeVisible();
      await expect(customerPage.getByRole('link', { name: /Back to List/i })).toBeVisible();

      const hasOverflow = await customerPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasOverflow).toBe(false);

      await customerPage.emulateMedia({ reducedMotion: 'reduce' });
      await expect(scene).toHaveAttribute('data-reduced-motion', 'true');
      await customerPage.emulateMedia({ reducedMotion: 'no-preference' });

      // 6. Owner clicks Delivered -> customer transitions to delivered view
      await card.getByRole('button', { name: /^Delivered$/i }).click();
      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('orders')
            .select('order_status')
            .eq('id', orderId)
            .single();
          return data?.order_status ?? null;
        }, { timeout: 20_000 })
        .toBe('delivered');

      await customerPage.reload();
      await expect(customerPage.getByRole('heading', { name: 'Delivered' })).toBeVisible({
        timeout: 20_000,
      });

      expect(customerConsoleErrors).toEqual([]);
    } finally {
      await ownerContext.close();
      await customerContext.close();
    }
  });

  test('in-panel Unbook clears rapido_booked_at before dispatch and restores red card', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(120_000);

    const suffix = uniqueSuffix();
    const prefix = `E2E-RPD-UNBK-${suffix}`;
    const phone = uniquePhone('95');
    resources.customerPhones.push(phone);
    const customerName = `${prefix} Customer`;

    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 220,
      deliveryFee: 20,
      createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    });
    resources.orderIds.push(orderId);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();

    try {
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(prefix)}`);
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });

      await card.getByTestId('rapido-control').getByRole('button', { name: 'Rapido', exact: true }).click();
      const panel = card.getByTestId('rapido-panel');
      await expect(panel.getByTestId('rapido-drop-qr')).toBeVisible({ timeout: 20_000 });
      await panel.getByRole('button', { name: 'Booked', exact: true }).click();

      const header = card.getByTestId('order-card-header');
      await expect(header).toHaveCSS('background-color', 'rgb(51, 139, 89)', { timeout: 20_000 });
      await expect(card.getByTestId('rapido-control').getByRole('button', { name: 'Booked', exact: true })).toBeVisible();

      // Unbook inside panel
      await panel.getByRole('button', { name: 'Unbook', exact: true }).click();
      await expect(header).toHaveCSS('background-color', 'rgb(214, 72, 71)', { timeout: 20_000 });
      await expect(card.getByTestId('rapido-control').getByRole('button', { name: 'Rapido', exact: true })).toBeVisible();
      await expect
        .poll(async () => {
          const { data } = await supabase
            .from('orders')
            .select('rapido_booked_at')
            .eq('id', orderId)
            .single();
          return data?.rapido_booked_at ?? null;
        }, { timeout: 20_000 })
        .toBeNull();
    } finally {
      await ownerContext.close();
    }
  });
});
