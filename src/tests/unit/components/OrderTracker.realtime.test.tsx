import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import OrderTracker from '@/components/OrderTracker';

vi.mock('@/components/LiveRiderMap', () => ({
  default: ({ riderLat, riderLng }: { riderLat: number | null; riderLng: number | null }) => (
    <div
      data-testid="live-rider-map"
      data-rider-lat={riderLat ?? ''}
      data-rider-lng={riderLng ?? ''}
    />
  ),
}));

const hoisted = vi.hoisted(() => ({
  getRiderLocationForOrder: vi.fn(),
  channel: vi.fn(),
  removeChannel: vi.fn(),
}));

vi.mock('@/app/actions/trackActions', () => ({
  getRiderLocationForOrder: hoisted.getRiderLocationForOrder,
}));

vi.mock('@/lib/supabase', () => ({
  supabase: { channel: hoisted.channel, removeChannel: hoisted.removeChannel },
}));

vi.mock('framer-motion', () => ({
  motion: new Proxy(
    {},
    {
      get: () =>
        ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
          <div {...rest}>{children}</div>,
    },
  ),
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

describe('OrderTracker rider tracking source (P1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getRiderLocationForOrder.mockResolvedValue({ success: false });
  });

  it('does not subscribe to the anon rider_locations realtime stream', () => {
    render(
      <OrderTracker
        orderId="order-1"
        initialStatus="out_for_delivery"
        riderIdProp="rider-123"
        orderLat={24.8}
        orderLng={85.02}
        disableInternalPolling
      />,
    );

    expect(hoisted.channel).not.toHaveBeenCalled();
  });

  it('renders the rider dot and live status from the server-action poll prop', async () => {
    render(
      <OrderTracker
        orderId="order-1"
        initialStatus="out_for_delivery"
        orderLat={24.8}
        orderLng={85.02}
        riderLocationProp={{ lat: 24.801, lng: 85.021 }}
        locationTsProp={new Date().toISOString()}
        disableInternalPolling
      />,
    );

    fireEvent.click(screen.getByTestId('show-map-button'));
    expect(await screen.findByTestId('live-rider-map')).toBeTruthy();
    expect(screen.getByText('Live Sync: Active')).toBeTruthy();
  });

  it('keeps polling when no realtime subscription exists', async () => {
    render(
      <OrderTracker
        orderId="order-1"
        initialStatus="out_for_delivery"
        orderLat={24.8}
        orderLng={85.02}
      />,
    );

    await vi.waitFor(() => {
      expect(hoisted.getRiderLocationForOrder).toHaveBeenCalledWith('order-1');
    });
    expect(hoisted.channel).not.toHaveBeenCalled();
  });

  it('shows a newly stored fix within the next 10 s poll', async () => {
    vi.useFakeTimers();
    try {
      const t0 = new Date('2026-12-13T12:00:00.000Z');
      const first = {
        success: true as const,
        riderId: 'rider-123',
        location: { lat: 24.79, lng: 85.01 },
        locationTs: t0.toISOString(),
      };
      const moved = {
        success: true as const,
        riderId: 'rider-123',
        location: { lat: 24.795, lng: 85.015 },
        locationTs: new Date(t0.getTime() + 10_000).toISOString(),
      };
      hoisted.getRiderLocationForOrder
        .mockResolvedValueOnce(first)
        .mockResolvedValue(moved);

      render(
        <OrderTracker
          orderId="order-1"
          initialStatus="out_for_delivery"
          orderLat={24.8}
          orderLng={85.02}
        />,
      );

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      fireEvent.click(screen.getByTestId('show-map-button'));
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });

      expect(screen.getByTestId('live-rider-map').getAttribute('data-rider-lat')).toBe('24.79');

      // A writer stores the rider's new fix; the next poll (10 s) must render
      // it, not keep the stale pin for another minute.
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

      expect(screen.getByTestId('live-rider-map').getAttribute('data-rider-lat')).toBe('24.795');
      expect(screen.getByTestId('live-rider-map').getAttribute('data-rider-lng')).toBe('85.015');
    } finally {
      vi.useRealTimers();
    }
  });
});
