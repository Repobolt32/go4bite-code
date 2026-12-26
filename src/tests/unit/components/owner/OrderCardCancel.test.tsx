import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
}));

import OrderCard from '@/components/owner/OrderCard';
import { toOrderRecord, type OrderRow } from '@/types/orders';
import { CANCEL_FREE_WINDOW_SECONDS } from '@/lib/cancellation';

function makeOrder(overrides: Partial<OrderRow> = {}) {
  return toOrderRecord({
    id: '11111111-2222-3333-4444-555555555555',
    friendly_id: '#ORD-2001',
    customer_name: 'Aarav Sharma',
    customer_phone: '9876543210',
    delivery_address: '42 Residency Road, Bengaluru',
    order_status: 'preparing',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 482,
    items: [{ id: 'i1', name: 'Paneer Bowl', quantity: 2, price: 241 }],
    created_at: '2026-12-20T10:00:00.000Z',
    updated_at: '2026-12-20T10:00:00.000Z',
    rider_id: null,
    rider_phone: null,
    ...overrides,
  } as unknown as OrderRow);
}

const lifecycle = {
  onAccept: vi.fn(),
  onFoodReady: vi.fn(),
  onDispatch: vi.fn(),
  onMarkDelivered: vi.fn(),
};

describe('OrderCard owner Cancel footer action (#195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows Cancel for preparing and ready, and hides it for out_for_delivery, delivered, and cancelled', () => {
    const onCancelOrder = vi.fn().mockResolvedValue({ success: true });
    for (const status of ['preparing', 'ready'] as const) {
      const { unmount } = render(
        <OrderCard
          order={makeOrder({ order_status: status })}
          updating={false}
          {...lifecycle}
          onCancelOrder={onCancelOrder}
        />,
      );
      expect(screen.getByTestId('owner-cancel-button')).toBeInTheDocument();
      unmount();
    }

    for (const status of ['out_for_delivery', 'delivered', 'cancelled'] as const) {
      const { unmount } = render(
        <OrderCard
          order={makeOrder({ order_status: status })}
          updating={false}
          {...lifecycle}
          onCancelOrder={onCancelOrder}
        />,
      );
      expect(screen.queryByTestId('owner-cancel-button')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('hides Cancel on a fresh confirmed order and reveals it after the 30-second window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T10:00:00.000Z'));
    const onCancelOrder = vi.fn().mockResolvedValue({ success: true });

    render(
      <OrderCard
        order={makeOrder({
          order_status: 'confirmed',
          payment_method: 'cod',
          payment_status: 'pending',
          created_at: new Date().toISOString(),
        })}
        updating={false}
        {...lifecycle}
        onCancelOrder={onCancelOrder}
      />,
    );

    expect(screen.queryByTestId('owner-cancel-button')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime((CANCEL_FREE_WINDOW_SECONDS + 1) * 1000);
    });

    expect(screen.getByTestId('owner-cancel-button')).toBeInTheDocument();
  });

  it('opens the inline reason form, validates the minimum length, submits trimmed reason, and reports failure inline', async () => {
    const onCancelOrder = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'Order status changed concurrently — please refresh.' })
      .mockResolvedValueOnce({ success: true });

    render(
      <OrderCard
        order={makeOrder({ order_status: 'ready' })}
        updating={false}
        {...lifecycle}
        onCancelOrder={onCancelOrder}
      />,
    );

    fireEvent.click(screen.getByTestId('owner-cancel-button'));
    expect(screen.getByTestId('owner-cancel-form')).toBeInTheDocument();

    // Empty / short reason refused client-side
    fireEvent.click(screen.getByTestId('owner-cancel-confirm'));
    expect(await screen.findByTestId('owner-cancel-error')).toHaveTextContent(/at least 3 characters/i);
    expect(onCancelOrder).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('owner-cancel-reason'), { target: { value: '  no  ' } });
    fireEvent.click(screen.getByTestId('owner-cancel-confirm'));
    expect(onCancelOrder).not.toHaveBeenCalled();

    // Valid reason → server error shown inline
    fireEvent.change(screen.getByTestId('owner-cancel-reason'), {
      target: { value: '  Customer asked to cancel  ' },
    });
    fireEvent.click(screen.getByTestId('owner-cancel-confirm'));

    await waitFor(() =>
      expect(onCancelOrder).toHaveBeenCalledWith(
        '11111111-2222-3333-4444-555555555555',
        'Customer asked to cancel',
      ),
    );
    expect(await screen.findByTestId('owner-cancel-error')).toHaveTextContent(
      'Order status changed concurrently — please refresh.',
    );

    // Retry succeeds
    fireEvent.click(screen.getByTestId('owner-cancel-confirm'));
    await waitFor(() => expect(onCancelOrder).toHaveBeenCalledTimes(2));
  });

  it('dismisses the form without calling the action', () => {
    const onCancelOrder = vi.fn().mockResolvedValue({ success: true });
    render(
      <OrderCard
        order={makeOrder({ order_status: 'preparing' })}
        updating={false}
        {...lifecycle}
        onCancelOrder={onCancelOrder}
      />,
    );

    fireEvent.click(screen.getByTestId('owner-cancel-button'));
    fireEvent.change(screen.getByTestId('owner-cancel-reason'), { target: { value: 'Mistake' } });
    fireEvent.click(screen.getByTestId('owner-cancel-dismiss'));

    expect(screen.queryByTestId('owner-cancel-form')).not.toBeInTheDocument();
    expect(onCancelOrder).not.toHaveBeenCalled();
  });

  it('does not use native confirm/prompt for cancel', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const promptSpy = vi.spyOn(window, 'prompt');
    const onCancelOrder = vi.fn().mockResolvedValue({ success: true });

    render(
      <OrderCard
        order={makeOrder({ order_status: 'preparing' })}
        updating={false}
        {...lifecycle}
        onCancelOrder={onCancelOrder}
      />,
    );

    fireEvent.click(screen.getByTestId('owner-cancel-button'));
    fireEvent.change(screen.getByTestId('owner-cancel-reason'), { target: { value: 'Out of stock' } });
    fireEvent.click(screen.getByTestId('owner-cancel-confirm'));
    await waitFor(() => expect(onCancelOrder).toHaveBeenCalled());

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
    promptSpy.mockRestore();
  });
});
