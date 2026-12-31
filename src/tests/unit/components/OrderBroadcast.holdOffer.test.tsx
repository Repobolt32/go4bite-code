import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  acceptOrder: vi.fn(),
  acceptSecondOrderOffer: vi.fn(),
  getOffersForRider: vi.fn(),
  rejectOffer: vi.fn(),
}));

vi.mock('@/app/actions/riderActions', () => actionMocks);
vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ push: vi.fn() }),
}));
vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import OrderBroadcast from '@/components/rider/OrderBroadcast';
import { BATCH_HOLD_WAIT_NOTICE } from '@/lib/restaurantBatchHolds';

function holdOffer(overrides: Record<string, unknown> = {}) {
  const activeId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const candidateId = 'bbbbbbbb-0000-4000-8000-000000000002';
  const restaurant = { lat: 12.97, lng: 77.59 };
  const leg = { distanceKm: 1, durationSeconds: 300 };
  const deadline = {
    orderId: activeId,
    deadlineAtMs: Date.parse('2026-12-31T11:00:00.000Z'),
    source: 'prep_deadline',
    soloTravelSeconds: 300,
    soloDistanceKm: 1,
  };
  return {
    activeOrderId: activeId,
    candidateOrderId: candidateId,
    stopOrder: [activeId, candidateId],
    firstOrderId: activeId,
    secondOrderId: candidateId,
    combinedPayout: 74,
    currentEarning: 44,
    additionalEarning: 30,
    firstStopPayout: { orderId: activeId, basePay: 40, returnPay: 0, peakPay: 4, total: 44 },
    secondStopPayout: { orderId: candidateId, basePay: 30, returnPay: 0, peakPay: 4, total: 34 },
    route: {
      riderLocation: { lat: 12.97, lng: 77.59, updatedAt: '2026-12-31T10:00:00.000Z' },
      restaurant,
      legs: {
        riderToRestaurant: { distanceKm: 0, durationSeconds: 0 },
        restaurantToFirstStop: leg,
        restaurantToSecondStop: leg,
        firstStopToSecondStop: leg,
      },
    },
    deadlines: { firstOrder: deadline, secondOrder: { ...deadline, orderId: candidateId } },
    version: 'v-hold',
    holdMode: true,
    kitchenWaitMinutes: 5,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  actionMocks.getOffersForRider.mockResolvedValue({
    success: true,
    data: [],
    secondOrderOffer: holdOffer(),
  });
});

describe('OrderBroadcast restaurant hold offer card', () => {
  it('shows hold label, ready-by deadlines, stop order and kitchen wait notice', async () => {
    render(
      <OrderBroadcast
        riderId="rider-1"
        sessionToken="tok"
        hasActiveOrder={false}
        isOnline={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('second-order-offer')).toBeTruthy());
    expect(screen.getByTestId('second-order-hold-label').textContent).toContain('Restaurant hold');
    expect(screen.getByTestId('second-order-ready-by').textContent).toContain('Ready by');
    expect(screen.getByTestId('second-order-stop-order').textContent).toContain('Stop 1');
    expect(screen.getByTestId('second-order-kitchen-wait').textContent).toBe(BATCH_HOLD_WAIT_NOTICE);
  });

  it('omits the kitchen wait notice when both parcels are ready', async () => {
    actionMocks.getOffersForRider.mockResolvedValue({
      success: true,
      data: [],
      secondOrderOffer: holdOffer({ kitchenWaitMinutes: 0 }),
    });
    render(
      <OrderBroadcast
        riderId="rider-1"
        sessionToken="tok"
        hasActiveOrder={false}
        isOnline={true}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('second-order-offer')).toBeTruthy());
    expect(screen.queryByTestId('second-order-kitchen-wait')).toBeNull();
  });

  it('hides hold details for a non-hold offer', async () => {
    const offer = holdOffer({ holdMode: undefined, kitchenWaitMinutes: undefined });
    actionMocks.getOffersForRider.mockResolvedValue({
      success: true,
      data: [],
      secondOrderOffer: offer,
    });
    render(
      <OrderBroadcast
        riderId="rider-1"
        sessionToken="tok"
        hasActiveOrder={false}
        isOnline={true}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('second-order-offer')).toBeTruthy());
    expect(screen.queryByTestId('second-order-hold-details')).toBeNull();
  });
});
