import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({
  getRiderLocationForOrder: vi.fn(),
  mapProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/app/actions/trackActions', () => ({
  getRiderLocationForOrder: mocks.getRiderLocationForOrder,
}));

vi.mock('@/components/LiveRiderMap', async () => {
  const React = await import('react');
  const MockLiveRiderMap = (props: Record<string, unknown>) => {
    mocks.mapProps.push(props);
    return React.createElement('div', { 'data-testid': 'live-rider-map' });
  };
  return { default: MockLiveRiderMap };
});

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLProps<HTMLDivElement>) => <div {...props}>{children}</div>,
    button: ({ children, ...props }: React.HTMLProps<HTMLButtonElement>) => <button {...props}>{children}</button>,
    span: ({ children, ...props }: React.HTMLProps<HTMLSpanElement>) => <span {...props}>{children}</span>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import OrderTracker from '@/components/OrderTracker';

const ORDER_ID = 'ce829371-28e3-4095-be54-7cbd25aa3ce7';
const T0 = Date.parse('2026-12-13T12:00:00.000Z');
const FIRST = { lat: 24.78, lng: 85.0 };
const SECOND = { lat: 24.7805, lng: 85.0005 };

function lastMapProps(): Record<string, unknown> {
  return mocks.mapProps[mocks.mapProps.length - 1];
}

describe('OrderTracker rider position poll cadence (issue #104)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    mocks.getRiderLocationForOrder.mockReset();
    mocks.mapProps.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a newly stored rider position within the next 10 s poll', async () => {
    mocks.getRiderLocationForOrder
      .mockResolvedValueOnce({
        success: true,
        riderId: 'rider-1',
        location: FIRST,
        locationTs: new Date(T0).toISOString(),
      })
      .mockResolvedValueOnce({
        success: true,
        riderId: 'rider-1',
        location: SECOND,
        locationTs: new Date(T0 + 10_000).toISOString(),
      });

    render(
      <OrderTracker
        orderId={ORDER_ID}
        initialStatus="out_for_delivery"
        orderLat={24.79}
        orderLng={85.02}
      />,
    );

    // The first fetch arms the tracker with the stored position.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('show-map-button'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(lastMapProps().riderLat).toBe(FIRST.lat);
    expect(lastMapProps().riderLng).toBe(FIRST.lng);

    // The next 10 s poll returns the newer stored position; the map must move
    // to it on that poll instead of holding the previous fix.
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.getRiderLocationForOrder).toHaveBeenCalledTimes(2);
    expect(lastMapProps().riderLat).toBe(SECOND.lat);
    expect(lastMapProps().riderLng).toBe(SECOND.lng);
  });
});
