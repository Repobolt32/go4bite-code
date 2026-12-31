import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const routerMocks = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
const actionMocks = vi.hoisted(() => ({
  verifyRiderPickupCode: vi.fn(),
  reportPickupIssue: vi.fn(),
  recordRestaurantArrival: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => routerMocks }));
vi.mock('@/app/actions/riderActions', () => ({
  verifyRiderPickupCode: actionMocks.verifyRiderPickupCode,
  reportPickupIssue: actionMocks.reportPickupIssue,
  recordRestaurantArrival: actionMocks.recordRestaurantArrival,
}));
vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
    a: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/rider/OrderBroadcast', () => ({
  default: () => <div data-testid="order-broadcast" />,
}));

import TerminalView from '@/components/rider/TerminalView';
import {
  BATCH_HOLD_LOCKED_PICKUP_MESSAGE,
  BATCH_HOLD_SECONDS,
} from '@/lib/restaurantBatchHolds';

function makeOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    friendly_id: 'FR-001',
    order_status: 'preparing',
    customer_name: 'Alice',
    delivery_address: '123 Main St',
    distance_km: 2.5,
    rider_earning: 45,
    lat: 12.9716,
    lng: 77.5946,
    manual_dispatch: false,
    batch_id: null,
    batch_index: null,
    rider_accepted_at: '2026-12-31T10:00:00.000Z',
    pickup_otp_verified_at: null,
    rider_started_at: null,
    pickup_issue_at: null,
    restaurant_arrived_at: null,
    ...overrides,
  };
}

function terminalElement(
  activeOrders: ReturnType<typeof makeOrder>[],
  props: Partial<React.ComponentProps<typeof TerminalView>> = {},
) {
  return (
    <TerminalView
      riderId="rider-1"
      sessionToken="rider-tok"
      isOnline={true}
      geoError={null}
      stats={null}
      activeOrders={activeOrders}
      actionLoading={false}
      onToggleOnline={vi.fn()}
      onStartRiding={vi.fn()}
      onDelivered={vi.fn().mockResolvedValue({ success: true })}
      onAcceptBroadcast={vi.fn()}
      {...props}
    />
  );
}

function renderTerminal(
  activeOrders: ReturnType<typeof makeOrder>[],
  props: Partial<React.ComponentProps<typeof TerminalView>> = {},
) {
  return render(terminalElement(activeOrders, props));
}

beforeEach(() => {
  vi.clearAllMocks();
  actionMocks.recordRestaurantArrival.mockResolvedValue({
    success: true,
    data: {
      orderId: 'order-1',
      arrivedAt: '2026-12-31T10:00:00.000Z',
      arrivalLat: 12.9717,
      arrivalLng: 77.5946,
      alreadyArrived: false,
    },
  });
});

describe('TerminalView restaurant arrival and live batch hold', () => {
  it('records restaurant arrival and refreshes the dashboard', async () => {
    renderTerminal([makeOrder()]);

    fireEvent.click(screen.getByTestId('arrived-at-restaurant-btn-order-1'));

    await waitFor(() => {
      expect(actionMocks.recordRestaurantArrival).toHaveBeenCalledWith(
        'rider-tok',
        'order-1',
        'rider-1',
      );
    });
    await waitFor(() => expect(routerMocks.refresh).toHaveBeenCalledTimes(1));
  });

  it('surfaces an arrival refusal message', async () => {
    actionMocks.recordRestaurantArrival.mockResolvedValue({
      success: false,
      error: 'You must be at the restaurant (within 200 m) to mark arrival.',
    });
    renderTerminal([makeOrder()]);

    fireEvent.click(screen.getByTestId('arrived-at-restaurant-btn-order-1'));

    await waitFor(() => {
      expect(screen.getByTestId('arrival-error-order-1').textContent).toContain('200 m');
    });
  });

  it('replaces the arrival button with an arrived state once recorded', () => {
    renderTerminal([
      makeOrder({ restaurant_arrived_at: '2026-12-31T10:01:00.000Z' }),
    ]);
    expect(screen.queryByTestId('arrived-at-restaurant-btn-order-1')).toBeNull();
    expect(screen.getByTestId('arrived-state-order-1')).toBeTruthy();
  });

  it('hides pickup entry and cannot-collect during a live hold and shows the countdown', () => {
    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + (BATCH_HOLD_SECONDS + 10) * 1000).toISOString();
    const hold = {
      id: 'hold-1',
      batch_id: 'batch-1',
      active_order_id: 'stop-1',
      candidate_order_id: 'stop-2',
      started_at: new Date(nowMs).toISOString(),
      expires_at: expiresAt,
    };
    renderTerminal(
      [
        makeOrder({
          id: 'stop-1',
          batch_id: 'batch-1',
          batch_index: 1,
          order_status: 'ready',
          batch_hold: hold,
        }),
        makeOrder({
          id: 'stop-2',
          batch_id: 'batch-1',
          batch_index: 2,
          order_status: 'ready',
        }),
      ],
      { serverNow: new Date(nowMs).toISOString() },
    );

    expect(screen.getByTestId('batch-hold-countdown')).toBeTruthy();
    expect(screen.getByTestId('batch-hold-remaining').textContent).toBe('5:00');
    expect(screen.getByText(BATCH_HOLD_LOCKED_PICKUP_MESSAGE)).toBeTruthy();
    expect(screen.queryByTestId('pickup-code-entry')).toBeNull();
    expect(screen.queryByRole('button', { name: /Cannot collect/i })).toBeNull();
  });

  it('syncs the server clock offset when serverNow arrives after mount', async () => {
    const realNow = Date.now();
    const serverNowMs = realNow + 10 * 60_000;
    const hold = {
      id: 'hold-1',
      batch_id: 'batch-1',
      active_order_id: 'stop-1',
      candidate_order_id: 'stop-2',
      started_at: new Date(serverNowMs).toISOString(),
      expires_at: new Date(serverNowMs + 60_000).toISOString(),
    };
    const orders = [
      makeOrder({
        id: 'stop-1',
        batch_id: 'batch-1',
        batch_index: 1,
        order_status: 'ready',
        batch_hold: hold,
      }),
      makeOrder({
        id: 'stop-2',
        batch_id: 'batch-1',
        batch_index: 2,
        order_status: 'ready',
      }),
    ];
    const view = renderTerminal(orders);
    view.rerender(
      terminalElement(orders, { serverNow: new Date(serverNowMs).toISOString() }),
    );

    await waitFor(() => {
      expect(screen.getByTestId('batch-hold-remaining').textContent).toBe('1:00');
    });
  });

  it('restores pickup actions once the hold expires', () => {
    const nowMs = Date.now();
    const hold = {
      id: 'hold-1',
      batch_id: 'batch-1',
      active_order_id: 'stop-1',
      candidate_order_id: 'stop-2',
      started_at: new Date(nowMs - 600_000).toISOString(),
      expires_at: new Date(nowMs - 300_000).toISOString(),
    };
    renderTerminal([
      makeOrder({
        id: 'stop-1',
        batch_id: 'batch-1',
        batch_index: 1,
        order_status: 'ready',
        batch_hold: hold,
      }),
      makeOrder({
        id: 'stop-2',
        batch_id: 'batch-1',
        batch_index: 2,
        order_status: 'ready',
      }),
    ]);

    expect(screen.queryByTestId('batch-hold-countdown')).toBeNull();
    expect(screen.getAllByTestId('pickup-code-entry')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /Cannot collect/i })).toHaveLength(2);
  });
});
