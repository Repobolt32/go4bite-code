import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button {...props}>{children}</button>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,QRDATA'),
  },
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
}));

import RapidoDispatch from '@/components/owner/RapidoDispatch';
import { createRapidoDropUrl } from '@/app/actions/rapidoDropActions';
import OrderCard from '@/components/owner/OrderCard';
import { toOrderRecord, type OrderRow } from '@/types/orders';

const orderId = '11111111-2222-3333-4444-555555555555';
const dropUrl = 'https://app.example.com/drop/token-abc';

function mintOk(url = dropUrl) {
  return {
    success: true,
    data: {
      url,
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    },
  };
}

function baseProps(overrides: Partial<React.ComponentProps<typeof RapidoDispatch>> = {}) {
  return {
    orderId,
    friendlyId: '#ORD-1001',
    customerName: 'Jane Doe',
    customerPhone: '9876543210',
    orderStatus: 'ready',
    riderId: null,
    isRapidoBooked: false,
    updating: false,
    onBookRapido: vi.fn().mockResolvedValue({ success: true }),
    onUnbookRapido: vi.fn().mockResolvedValue({ success: true }),
    onDispatch: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('RapidoDispatch — open-only panel, Booked declare, Dispatched, and in-panel Unbook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createRapidoDropUrl).mockResolvedValue(mintOk());
  });

  it('clicking Rapido opens the panel and mints QR without booking, and removes Get Address/tracking/WhatsApp/pre-book Dispatched', async () => {
    const props = baseProps({ orderStatus: 'preparing' });
    render(<RapidoDispatch {...props} />);

    expect(screen.getByTestId('rapido-control')).toBeInTheDocument();
    expect(screen.queryByTestId('rapido-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unbook/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Rapido$/i }));

    expect(await screen.findByTestId('rapido-panel')).toBeInTheDocument();
    expect(createRapidoDropUrl).toHaveBeenCalledWith(orderId);
    expect(props.onBookRapido).not.toHaveBeenCalled();

    const qr = await screen.findByTestId('rapido-drop-qr');
    expect(qr).toHaveAttribute('src', 'data:image/png;base64,QRDATA');
    expect(screen.getByRole('button', { name: /^Booked$/i })).toBeInTheDocument();
    expect(screen.getByText(/Scan QR on phone/i)).toBeInTheDocument();

    expect(screen.queryByTestId('rapido-get-address')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/tracking link/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Paste Rapido tracking link/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Send Tracking to Customer/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Dispatched$/i })).not.toBeInTheDocument();
  });

  it('clicking Booked inside the panel invokes onBookRapido once and prevents double-click races', async () => {
    let resolveBook: ((v: { success: boolean }) => void) | undefined;
    const onBookRapido = vi.fn(
      () =>
        new Promise<{ success: boolean }>((resolve) => {
          resolveBook = resolve;
        }),
    );
    const props = baseProps({ orderStatus: 'preparing', onBookRapido });
    const { rerender } = render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /^Rapido$/i }));
    const bookBtn = await screen.findByRole('button', { name: /^Booked$/i });
    fireEvent.click(bookBtn);
    fireEvent.click(bookBtn);

    expect(onBookRapido).toHaveBeenCalledTimes(1);
    expect(onBookRapido).toHaveBeenCalledWith(orderId);

    resolveBook?.({ success: true });
    await waitFor(() => expect(bookBtn).not.toBeDisabled());

    rerender(<RapidoDispatch {...props} isRapidoBooked />);
    expect(screen.getByTestId('rapido-booked-badge')).toHaveTextContent('Booked');
    expect(screen.queryByRole('button', { name: /^Booked$/i })).toBeInTheDocument(); // card control toggles panel
    expect(screen.getByTestId('rapido-panel')).toBeInTheDocument();
  });

  it('shows inline error when booking fails without native dialogs and leaves card unbooked', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const props = baseProps({
      onBookRapido: vi.fn().mockResolvedValue({ success: false, error: 'Rapido unavailable' }),
    });
    render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /^Rapido$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Booked$/i }));

    expect(await screen.findByTestId('rapido-control-error')).toHaveTextContent('Rapido unavailable');
    expect(screen.getByRole('button', { name: /^Rapido$/i })).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('booked state shows plain yellow Booked card control without inline Unbook, and post-book panel shows ✓ Booked, gated Dispatched, and in-panel Unbook', async () => {
    const props = baseProps({ orderStatus: 'preparing', isRapidoBooked: true });
    const { rerender } = render(<RapidoDispatch {...props} />);

    const control = screen.getByTestId('rapido-control');
    const cardBookedBtn = screen.getByRole('button', { name: /^Booked$/i });
    expect(control).toContainElement(cardBookedBtn);
    expect(screen.queryByRole('button', { name: /Unbook/i })).not.toBeInTheDocument();

    fireEvent.click(cardBookedBtn);
    const panel = await screen.findByTestId('rapido-panel');
    expect(await screen.findByTestId('rapido-drop-qr')).toBeInTheDocument();
    expect(props.onUnbookRapido).not.toHaveBeenCalled();

    const badge = screen.getByTestId('rapido-booked-badge');
    expect(badge.tagName).not.toBe('BUTTON');
    expect(badge).toHaveTextContent('Booked');

    // Preparing: Dispatched disabled with helper message
    const dispatchedBtn = screen.getByRole('button', { name: /^Dispatched$/i });
    expect(dispatchedBtn).toBeDisabled();
    expect(screen.getByText('Mark Food Is Ready first')).toBeInTheDocument();

    // Unbook lives inside the panel, not on the card toggle button
    const unbookBtn = screen.getByRole('button', { name: /^Unbook$/i });
    expect(panel).toContainElement(unbookBtn);
    expect(cardBookedBtn).not.toContainElement(unbookBtn);

    // Ready: Dispatched becomes enabled and calls onDispatch once
    rerender(<RapidoDispatch {...props} orderStatus="ready" />);
    const readyDispatched = screen.getByRole('button', { name: /^Dispatched$/i });
    expect(readyDispatched).toBeEnabled();
    expect(screen.queryByText('Mark Food Is Ready first')).not.toBeInTheDocument();
    fireEvent.click(readyDispatched);
    await waitFor(() => expect(props.onDispatch).toHaveBeenCalledTimes(1));
    expect(props.onDispatch).toHaveBeenCalledWith(orderId);
  });

  it('in-panel Unbook calls onUnbookRapido and closes panel on success, or shows error inline on failure', async () => {
    const failingProps = baseProps({
      isRapidoBooked: true,
      onUnbookRapido: vi.fn().mockResolvedValue({ success: false, error: 'Cannot unbook' }),
    });
    const { rerender } = render(<RapidoDispatch {...failingProps} />);

    fireEvent.click(screen.getByRole('button', { name: /^Booked$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Unbook$/i }));
    expect(await screen.findByTestId('rapido-control-error')).toHaveTextContent('Cannot unbook');
    expect(screen.getByTestId('rapido-panel')).toBeInTheDocument();

    const okUnbook = vi.fn().mockResolvedValue({ success: true });
    rerender(<RapidoDispatch {...failingProps} onUnbookRapido={okUnbook} />);
    fireEvent.click(screen.getByRole('button', { name: /^Unbook$/i }));
    await waitFor(() => expect(okUnbook).toHaveBeenCalledWith(orderId));
    await waitFor(() => expect(screen.queryByTestId('rapido-panel')).not.toBeInTheDocument());
  });

  it('shows a mint error with Retry and recovers', async () => {
    vi.mocked(createRapidoDropUrl)
      .mockResolvedValueOnce({ success: false, error: 'Mint failed' })
      .mockResolvedValueOnce(mintOk());
    const props = baseProps({ isRapidoBooked: true });
    render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /^Booked$/i }));
    expect(await screen.findByTestId('rapido-mint-error')).toHaveTextContent('Mint failed');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('rapido-drop-qr')).toBeInTheDocument();
  });

  it('keeps an ineligible panel for confirmed/rider-assigned orders with no QR, booking, dispatch, or tracking actions', () => {
    render(
      <RapidoDispatch
        {...baseProps({ orderStatus: 'confirmed', isRapidoBooked: false })}
      />,
    );

    expect(screen.getByTestId('rapido-tools')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open Rapido panel/i }));
    expect(screen.getByTestId('rapido-ineligible-reason')).toHaveTextContent(
      /only available for preparing or ready orders with no rider assigned/i,
    );
    expect(createRapidoDropUrl).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rapido-drop-qr')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Booked$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Dispatched$/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/tracking link/i)).not.toBeInTheDocument();
  });

  it('treats rider-assigned orders as ineligible for Drop Page minting without inline Unbook', () => {
    render(
      <RapidoDispatch
        {...baseProps({ orderStatus: 'ready', riderId: 'rider-1', isRapidoBooked: true })}
      />,
    );

    expect(screen.getByTestId('rapido-tools')).toBeInTheDocument();
    expect(screen.queryByTestId('rapido-control')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Unbook$/i })).not.toBeInTheDocument();
  });
});

describe('OrderCard Rapido integration', () => {
  function makeOrderRow(overrides: Partial<OrderRow> = {}): OrderRow {
    return {
      id: orderId,
      friendly_id: '#ORD-1001',
      customer_name: 'Jane Doe',
      customer_phone: '9876543210',
      delivery_address: '123 MG Road, Bengaluru',
      order_status: 'ready',
      payment_status: 'pending',
      payment_method: 'cod',
      total_amount: 450,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 225 }],
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
      batch_id: null,
      distance_km: 2.5,
      lat: 12.9716,
      lng: 77.5946,
      rider_id: null,
      rider_phone: null,
      rapido_booked_at: null,
      ...overrides,
    } as unknown as OrderRow;
  }

  it.each([
    ['confirmed', null, 'rapido-tools'],
    ['preparing', 'rider-1', 'rapido-tools'],
    ['preparing', null, 'rapido-control'],
    ['ready', null, 'rapido-control'],
    ['out_for_delivery', null, null],
  ] as const)('status %s with rider %s renders %s', (status, riderId, testId) => {
    const order = toOrderRecord(makeOrderRow({ order_status: status, rider_id: riderId }));
    render(
      <OrderCard
        order={order}
        updating={false}
        onBookRapido={vi.fn().mockResolvedValue({ success: true })}
        onUnbookRapido={vi.fn().mockResolvedValue({ success: true })}
      />,
    );
    if (testId) {
      expect(screen.getByTestId(testId)).toBeInTheDocument();
    } else {
      expect(screen.queryByTestId(/^rapido-(control|tools)$/)).not.toBeInTheDocument();
    }
  });

  it('renders green header with PREPARING · RAPIDO / READY · RAPIDO, hides footer Dispatch when booked, and preserves KOT/Bill actions', async () => {
    const onPrintKot = vi.fn();
    const onPrintBill = vi.fn();
    const onFoodReady = vi.fn();
    const onDispatch = vi.fn();

    const preparingBooked = toOrderRecord(
      makeOrderRow({ order_status: 'preparing', rapido_booked_at: '2026-12-25T10:00:00Z' }),
    );
    const { rerender } = render(
      <OrderCard
        order={preparingBooked}
        updating={false}
        onFoodReady={onFoodReady}
        onDispatch={onDispatch}
        onPrintKot={onPrintKot}
        onPrintBill={onPrintBill}
        onBookRapido={vi.fn().mockResolvedValue({ success: true })}
        onUnbookRapido={vi.fn().mockResolvedValue({ success: true })}
      />,
    );

    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-assigned');
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('PREPARING · RAPIDO');

    // Open Rapido panel and verify KOT still fires
    fireEvent.click(screen.getByRole('button', { name: /^Booked$/i }));
    expect(await screen.findByTestId('rapido-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^KOT$/i }));
    expect(onPrintKot).toHaveBeenCalledWith(orderId);
    expect(screen.getByRole('button', { name: /^Food Is Ready$/i })).toBeInTheDocument();

    // Ready + Rapido booked: green header READY · RAPIDO, Bill kept, footer Dispatch hidden
    const readyBooked = toOrderRecord(
      makeOrderRow({ order_status: 'ready', rapido_booked_at: '2026-12-25T10:00:00Z' }),
    );
    rerender(
      <OrderCard
        order={readyBooked}
        updating={false}
        onFoodReady={onFoodReady}
        onDispatch={onDispatch}
        onPrintKot={onPrintKot}
        onPrintBill={onPrintBill}
        onBookRapido={vi.fn().mockResolvedValue({ success: true })}
        onUnbookRapido={vi.fn().mockResolvedValue({ success: true })}
      />,
    );

    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-assigned');
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('READY · RAPIDO');
    expect(screen.queryByRole('button', { name: /^Dispatch$/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Bill$/i }));
    expect(onPrintBill).toHaveBeenCalledWith(orderId);
  });

  it('renders no Rapido controls on inactive delivered/cancelled cards', () => {
    for (const status of ['delivered', 'cancelled'] as const) {
      const order = toOrderRecord(makeOrderRow({ order_status: status, rider_id: null }));
      const { unmount } = render(
        <OrderCard
          order={order}
          updating={false}
          onBookRapido={vi.fn().mockResolvedValue({ success: true })}
          onUnbookRapido={vi.fn().mockResolvedValue({ success: true })}
        />,
      );
      expect(screen.queryByTestId(/^rapido-(control|tools)$/)).not.toBeInTheDocument();
      unmount();
    }
  });
});
