import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/app/actions/returnOtpActions', () => ({
  getOrderReturnOtp: vi.fn().mockResolvedValue({
    success: true,
    data: { otp: '654321', expiresAt: new Date(Date.now() + 60_000).toISOString(), attempts: 0, lockedUntil: null },
  }),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  confirmFoodReturn: vi.fn().mockResolvedValue({ success: true }),
  forceCloseReturn: vi.fn().mockResolvedValue({ success: true }),
}));

import OrderCard from '@/components/owner/OrderCard';
import { toOrderRecord, type OrderRow } from '@/types/orders';

function makeOrder(overrides: Partial<OrderRow> = {}) {
  return toOrderRecord({
    id: '11111111-2222-3333-4444-555555555555',
    friendly_id: '#ORD-1042',
    customer_name: 'Aarav Sharma',
    customer_phone: '9876543210',
    delivery_address: '42 Residency Road, Bengaluru',
    order_status: 'preparing',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 482,
    items: [
      { id: 'item-1', name: 'Paneer Butter Masala', quantity: 2, price: 200 },
      { id: 'item-2', name: 'Butter Naan', quantity: 2, price: 41 },
    ],
    customer_help_message: "Don't send cutlery, tissues and straws",
    created_at: '2026-12-21T10:00:00.000Z',
    updated_at: '2026-12-21T10:00:00.000Z',
    batch_id: null,
    distance_km: 2.5,
    lat: 12.9716,
    lng: 77.5946,
    rider_id: null,
    rider_phone: null,
    rider_earning: 45,
    prep_deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
    ...overrides,
  } as unknown as OrderRow);
}

const handlers = {
  onAccept: vi.fn(),
  onFoodReady: vi.fn(),
  onDispatch: vi.fn(),
  onMarkDelivered: vi.fn(),
  onConfirmDeliveryOverride: vi.fn(),
  onBookRapido: vi.fn(),
  onUnbookRapido: vi.fn(),
  onPrintKot: vi.fn(),
  onPrintBill: vi.fn(),
};

describe('OrderCard live redesign contract (#164)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/pickup-code')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ success: true, data: { code: '2946' } }),
          });
        }
        if (String(url).includes('/api/admin/riders/')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: { name: 'Vikram', phone: '9123456789', is_online: true },
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: null }),
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses red header band and PREPARING pill for unassigned current order, keeping .glass-card root', () => {
    const order = makeOrder({ order_status: 'preparing', rider_id: null });
    const { container } = render(<OrderCard order={order} updating={false} {...handlers} />);

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain('glass-card');

    const header = screen.getByTestId('order-card-header');
    expect(header.className).toContain('bg-order-band-unassigned');

    const pill = screen.getByTestId('order-status-pill');
    expect(pill).toHaveTextContent('PREPARING');
    expect(pill.className).toContain('bg-order-pill-unassigned-bg');
    expect(pill.className).toContain('text-order-pill-unassigned-text');

    expect(screen.getByText('#ORD-1042')).toBeInTheDocument();
    expect(header).toHaveTextContent(/BILL:\s*₹482/i);
    expect(header).toHaveTextContent(/Paid/i);
  });

  it('uses green header band and PREPARING · RIDER ASSIGNED pill when rider is assigned', async () => {
    const order = makeOrder({ order_status: 'preparing', rider_id: 'rider-1', rider_phone: '9123456789' });
    render(<OrderCard order={order} updating={false} {...handlers} />);

    const header = screen.getByTestId('order-card-header');
    expect(header.className).toContain('bg-order-band-assigned');

    const pill = screen.getByTestId('order-status-pill');
    expect(pill).toHaveTextContent('PREPARING · RIDER ASSIGNED');
    expect(pill.className).toContain('bg-order-pill-assigned-bg');
    expect(pill.className).toContain('text-order-pill-assigned-text');

    const assignedBar = screen.getByRole('button', { name: /Assigned/i });
    expect(assignedBar).toHaveTextContent('View');
    fireEvent.click(assignedBar);
    expect(await screen.findByText('Vikram')).toBeInTheDocument();
    expect(assignedBar).toHaveTextContent('Assigned: Vikram');
    expect(screen.getByRole('link', { name: '9123456789' })).toHaveAttribute(
      'href',
      'tel:9123456789',
    );
  });

  it('uses blue header band and OUT FOR DELIVERY pill for dispatched order', () => {
    const order = makeOrder({ order_status: 'out_for_delivery', rider_id: 'rider-1' });
    render(<OrderCard order={order} updating={false} {...handlers} />);

    const header = screen.getByTestId('order-card-header');
    expect(header.className).toContain('bg-order-band-dispatched');

    const pill = screen.getByTestId('order-status-pill');
    expect(pill).toHaveTextContent('OUT FOR DELIVERY');
    expect(pill.className).toContain('bg-order-pill-dispatched-bg');
    expect(pill.className).toContain('text-order-pill-dispatched-text');
  });

  it('renders Customer & Items collapsed by default and expands inline to show contact, address, line-priced items, and help message', () => {
    const order = makeOrder();
    const { container } = render(<OrderCard order={order} updating={false} {...handlers} />);

    const details = container.querySelector('details') as HTMLDetailsElement;
    expect(details).toBeInTheDocument();
    expect(details.open).toBe(false);

    const summary = screen.getByText('Customer & Items');
    expect(summary).toBeInTheDocument();

    fireEvent.click(summary);
    expect(details.open).toBe(true);

    expect(screen.getByText('Aarav Sharma')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '9876543210' })).toHaveAttribute('href', 'tel:9876543210');
    expect(screen.getByText('42 Residency Road, Bengaluru')).toBeInTheDocument();
    expect(screen.getByText(/2x Paneer Butter Masala/)).toBeInTheDocument();
    expect(screen.getByText('₹400')).toBeInTheDocument();
    expect(screen.getByText('₹82')).toBeInTheDocument();
    expect(screen.getByText("Don't send cutlery, tissues and straws")).toBeInTheDocument();

    const panel = screen.getByTestId('customer-details-panel');
    expect(panel.className).toContain('bg-white');
    expect(panel.className).not.toContain('bg-slate-100');
    expect(panel.className).toContain('overflow-y-auto');
    expect(panel.className).toContain('max-h-');
    expect(within(panel).queryByText('Order total')).not.toBeInTheDocument();
    expect(screen.queryByText(/Open in Maps/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('order-card-header')).toHaveTextContent('₹482');
  });

  it('shows unassigned rider strip with tap toggle and avoids duplicate offline chips', async () => {
    const order = makeOrder({ order_status: 'preparing', rider_id: null });
    render(<OrderCard order={order} updating={false} {...handlers} />);

    const strip = screen.getByRole('button', { name: /Unassigned/i });
    expect(strip.className).toContain('bg-order-strip-unassigned');
    expect(strip).toHaveTextContent('View');

    fireEvent.click(strip);
    expect(screen.getByText(/rider app/i)).toBeInTheDocument();
  });

  it('renders the pickup code only inside the rider strip for preparing/ready live cards', async () => {
    const preparing = makeOrder({ order_status: 'preparing' });
    const { unmount } = render(<OrderCard order={preparing} updating={false} {...handlers} />);

    const strip = screen.getByTestId('rider-strip');
    expect(await within(strip).findByTestId('pickup-code-panel')).toBeInTheDocument();
    expect(screen.getAllByTestId('pickup-code-panel')).toHaveLength(1);
    expect(screen.getByText('2946')).toBeInTheDocument();
    expect(screen.queryByTestId('return-otp-code')).not.toBeInTheDocument();
    unmount();

    const confirmed = makeOrder({ order_status: 'confirmed' });
    render(<OrderCard order={confirmed} updating={false} {...handlers} />);
    expect(screen.queryByTestId('pickup-code-panel')).not.toBeInTheDocument();
  });

  it('uses primary orange CTA token and shows Cancel only on cancellable active cards', () => {
    const onCancelOrder = vi.fn().mockResolvedValue({ success: true });
    for (const status of ['confirmed', 'preparing', 'ready', 'out_for_delivery'] as const) {
      const order = makeOrder({
        order_status: status,
        rider_id: status === 'out_for_delivery' ? 'rider-1' : null,
        created_at: '2026-12-20T00:00:00.000Z',
      });
      const { unmount } = render(
        <OrderCard order={order} updating={false} {...handlers} onCancelOrder={onCancelOrder} />,
      );

      if (status === 'out_for_delivery') {
        expect(screen.queryByRole('button', { name: /^Unable to fulfil$/i })).not.toBeInTheDocument();
        expect(screen.queryByTestId('owner-cancel-button')).not.toBeInTheDocument();
      } else {
        expect(screen.getByTestId('owner-cancel-button')).toHaveTextContent('Unable to fulfil');
      }

      const primaryLabels: Record<typeof status, RegExp> = {
        confirmed: /^Accept Order$/i,
        preparing: /^Food Is Ready$/i,
        ready: /^Dispatch$/i,
        out_for_delivery: /^Override$/i,
      };
      const cta = screen.getByRole('button', { name: primaryLabels[status] });
      expect(cta.className).toContain('bg-order-cta');
      unmount();
    }
  });

  it('tapping assigned rider strip reveals offline warning once without duplicate banner', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/api/admin/riders/')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: { name: 'Vikram', phone: '9123456789', is_online: false },
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: null }),
        });
      }),
    );

    const order = makeOrder({ order_status: 'ready', rider_id: 'rider-1', batch_id: 'batch-1' });
    render(<OrderCard order={order} updating={false} {...handlers} />);

    const strip = screen.getByRole('button', { name: /Assigned/i });
    expect(strip.className).toContain('bg-order-strip-assigned');
    expect(screen.queryByText(/offline/i)).not.toBeInTheDocument();

    fireEvent.click(strip);
    await waitFor(() => expect(screen.getAllByText(/offline/i)).toHaveLength(1));
    expect(screen.getByText(/trip won’t dispatch/i)).toBeInTheDocument();
  });

  it('renders green header with PREPARING · RAPIDO / READY · RAPIDO, Rapido booked strip, hidden footer Dispatch, and blue Rapido OFD card without Override', () => {
    const preparingBooked = makeOrder({
      order_status: 'preparing',
      rider_id: null,
      rapido_booked_at: '2026-12-25T10:00:00.000Z',
    });
    const { rerender } = render(<OrderCard order={preparingBooked} updating={false} {...handlers} />);

    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-assigned');
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('PREPARING · RAPIDO');
    const rapidoStrip = screen.getByRole('button', { name: /Rapido booked/i });
    expect(rapidoStrip.className).toContain('bg-order-strip-assigned');
    fireEvent.click(rapidoStrip);
    expect(screen.getByText('No in-app rider — handled via Rapido.')).toBeInTheDocument();

    const readyBooked = makeOrder({
      order_status: 'ready',
      rider_id: null,
      rapido_booked_at: '2026-12-25T10:00:00.000Z',
    });
    rerender(<OrderCard order={readyBooked} updating={false} {...handlers} />);
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-assigned');
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('READY · RAPIDO');
    expect(screen.queryByRole('button', { name: /^Dispatch$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Bill$/i })).toBeInTheDocument();

    const ofdBooked = makeOrder({
      order_status: 'out_for_delivery',
      rider_id: null,
      rapido_booked_at: '2026-12-25T10:00:00.000Z',
      pickup_otp_verified_at: '2026-12-25T10:05:00.000Z',
      manual_dispatch: true,
    });
    rerender(<OrderCard order={ofdBooked} updating={false} {...handlers} />);
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-dispatched');
    expect(screen.getByTestId('order-card-header')).toHaveTextContent('Dispatch');
    expect(screen.getByTestId('order-card-header')).toHaveTextContent('Rapido');
    expect(screen.getByTestId('ofd-rider-status')).toHaveTextContent('Rapido • Out for Delivery');
    expect(screen.getByRole('button', { name: /^Delivered$/i })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Override$/i })).not.toBeInTheDocument();
  });
});
