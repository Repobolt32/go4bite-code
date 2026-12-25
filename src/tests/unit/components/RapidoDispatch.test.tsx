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

import RapidoDispatch, { buildTrackingWaUrl } from '@/components/owner/RapidoDispatch';
import { createRapidoDropUrl } from '@/app/actions/rapidoDropActions';
import { restaurant } from '../../../../config/restaurant';
import OrderCard from '@/components/owner/OrderCard';
import { toOrderRecord, type OrderRow } from '@/types/orders';

const orderId = '11111111-2222-3333-4444-555555555555';
const dropUrl = 'https://app.example.com/drop/token-abc';

function mintOk(url = dropUrl) {
  return {
    success: true,
    data: {
      url,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    },
  };
}

function baseProps(overrides: Partial<React.ComponentProps<typeof RapidoDispatch>> = {}) {
  return {
    orderId,
    friendlyId: '#GR-1001',
    customerName: 'Jane Doe',
    customerPhone: '9876543210',
    orderStatus: 'ready',
    riderId: null,
    isRapidoBooked: false,
    updating: false,
    onBookRapido: vi.fn().mockResolvedValue({ success: true }),
    onUnbookRapido: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  };
}

describe('RapidoDispatch — single control and Drop Page panel (#200)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createRapidoDropUrl).mockResolvedValue(mintOk());
  });

  it('buildTrackingWaUrl builds encoded wa.me link with tracking URL', () => {
    const url = buildTrackingWaUrl('9000000001', 'Jane Doe', 'https://rapido.bike/track/xyz123');
    expect(url).toContain('https://wa.me/919000000001?text=');
    const rawText = decodeURIComponent(url.split('text=')[1]);
    expect(rawText).toBe(
      `Hi Jane Doe! 🛵 Your ${restaurant.name} order is on the way.\nTrack here: https://rapido.bike/track/xyz123`,
    );
  });

  it('renders one control region with Book Rapido for eligible unbooked orders, books, and then opens the panel', async () => {
    const props = baseProps();
    const { rerender } = render(<RapidoDispatch {...props} />);

    expect(screen.getByTestId('rapido-control')).toBeInTheDocument();
    expect(screen.queryByTestId('rapido-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unbook/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open Rapido/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Book Rapido/i }));
    await waitFor(() => expect(props.onBookRapido).toHaveBeenCalledWith(orderId));

    expect(await screen.findByTestId('rapido-panel')).toBeInTheDocument();
    expect(createRapidoDropUrl).toHaveBeenCalledWith(orderId);

    rerender(<RapidoDispatch {...props} isRapidoBooked />);
    expect(screen.getByRole('button', { name: /Booked for Rapido/i })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Unbook/i })).toHaveLength(1);
  });

  it('does not open the panel when booking fails and shows the error inline without native dialogs', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const props = baseProps({
      onBookRapido: vi.fn().mockResolvedValue({ success: false, error: 'Rapido unavailable' }),
    });
    render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /Book Rapido/i }));

    expect(await screen.findByTestId('rapido-control-error')).toHaveTextContent('Rapido unavailable');
    expect(screen.queryByTestId('rapido-panel')).not.toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('shows booked state where the primary area reopens the panel without unbooking and inline Unbook calls the action', async () => {
    const props = baseProps({ isRapidoBooked: true });
    render(<RapidoDispatch {...props} />);

    const booked = screen.getByRole('button', { name: /Booked for Rapido/i });
    fireEvent.click(booked);
    expect(await screen.findByTestId('rapido-panel')).toBeInTheDocument();
    expect(props.onUnbookRapido).not.toHaveBeenCalled();
    expect(createRapidoDropUrl).toHaveBeenCalledTimes(1);

    // Reopening mints a fresh link
    fireEvent.click(screen.getByRole('button', { name: /Close Rapido panel/i }));
    expect(screen.queryByTestId('rapido-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Booked for Rapido/i }));
    await waitFor(() => expect(createRapidoDropUrl).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('button', { name: /Unbook/i }));
    await waitFor(() => expect(props.onUnbookRapido).toHaveBeenCalledWith(orderId));
  });

  it('shows unbook failures inline', async () => {
    const props = baseProps({
      isRapidoBooked: true,
      onUnbookRapido: vi.fn().mockResolvedValue({ success: false, error: 'Cannot unbook' }),
    });
    render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /Unbook/i }));
    expect(await screen.findByTestId('rapido-control-error')).toHaveTextContent('Cannot unbook');
  });

  it('renders the Drop Page QR immediately on open, Get Address opens the same URL in a new tab, and the tracking tool still works', async () => {
    const props = baseProps({ isRapidoBooked: true });
    render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /Booked for Rapido/i }));

    const qr = await screen.findByTestId('rapido-drop-qr');
    expect(qr).toHaveAttribute('src', 'data:image/png;base64,QRDATA');

    const getAddress = screen.getByTestId('rapido-get-address');
    expect(getAddress).toHaveAttribute('href', dropUrl);
    expect(getAddress).toHaveAttribute('target', '_blank');
    expect(getAddress).toHaveAttribute('rel', 'noopener noreferrer');

    // Removed shortcuts
    expect(screen.queryByText(/Msg Customer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Rapido WhatsApp tools/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Paste Rapido tracking link/i }));
    const input = screen.getByPlaceholderText('Paste Rapido tracking link...');
    fireEvent.change(input, { target: { value: 'https://rapido.bike/track/abc' } });
    const sendLink = screen.getByRole('link', { name: /Send Tracking to Customer/i });
    expect(sendLink.getAttribute('href')).toBe(
      buildTrackingWaUrl('9876543210', 'Jane Doe', 'https://rapido.bike/track/abc'),
    );
    expect(sendLink).toHaveAttribute('target', '_blank');
    expect(sendLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows a mint error with Retry and recovers', async () => {
    vi.mocked(createRapidoDropUrl)
      .mockResolvedValueOnce({ success: false, error: 'Mint failed' })
      .mockResolvedValueOnce(mintOk());
    const props = baseProps({ isRapidoBooked: true });
    render(<RapidoDispatch {...props} />);

    fireEvent.click(screen.getByRole('button', { name: /Booked for Rapido/i }));
    expect(await screen.findByTestId('rapido-mint-error')).toHaveTextContent('Mint failed');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('rapido-drop-qr')).toBeInTheDocument();
  });

  it('keeps a trigger and ineligible reason for non-eligible orders (prevents minting)', async () => {
    render(
      <RapidoDispatch
        {...baseProps({ orderStatus: 'confirmed', isRapidoBooked: false })}
      />,
    );

    expect(screen.getByTestId('rapido-tools')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Book Rapido/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Open Rapido panel/i }));
    expect(screen.getByTestId('rapido-ineligible-reason')).toHaveTextContent(
      /only available for preparing or ready orders with no rider assigned/i,
    );
    expect(createRapidoDropUrl).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Paste Rapido tracking link/i })).toBeInTheDocument();
  });

  it('treats rider-assigned orders as ineligible for Drop Page minting', () => {
    render(
      <RapidoDispatch
        {...baseProps({ orderStatus: 'ready', riderId: 'rider-1', isRapidoBooked: true })}
      />,
    );

    expect(screen.getByTestId('rapido-tools')).toBeInTheDocument();
    expect(screen.queryByTestId('rapido-control')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Unbook/i })).toBeInTheDocument();
  });
});

describe('OrderCard Rapido integration (#200)', () => {
  function makeOrderRow(overrides: Partial<OrderRow> = {}): OrderRow {
    return {
      id: orderId,
      friendly_id: '#GR-1001',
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
    ['out_for_delivery', null, 'rapido-tools'],
    ['delivered', null, 'rapido-tools'],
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
    expect(screen.getByTestId(testId)).toBeInTheDocument();
  });
});
