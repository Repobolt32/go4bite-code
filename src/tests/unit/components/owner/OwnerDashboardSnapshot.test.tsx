import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { OrderRecord } from '@/types/orders';
import type { OwnerDashboardSnapshotData } from '@/app/actions/ownerActions';

const mocks = vi.hoisted(() => ({
  getOwnerDashboardSnapshot: vi.fn(),
  getOrdersForOwner: vi.fn(),
  getBatchRecommendations: vi.fn(),
  getLostBatchAlerts: vi.fn(),
  getPendingReturnOrderIds: vi.fn(),
  getMonthlyUsage: vi.fn(),
  acceptOrder: vi.fn(),
  markFoodReady: vi.fn(),
  confirmFoodReturn: vi.fn(),
  getOrderReturnOtp: vi.fn(),
  getRiderInfoById: vi.fn(),
}));

let searchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
}));

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ push: vi.fn() }),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    button: ({ children, ...props }: React.HTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/printing/client', () => ({
  printReceipt: vi.fn(),
  canPrint: () => false,
  PRINT_SKIPPED: 'PRINT_SKIPPED_NO_ELECTRON',
}));

vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: mocks.acceptOrder,
  markFoodReady: mocks.markFoodReady,
  dispatchOrder: vi.fn(),
  markDeliveredByOwner: vi.fn(),
  ownerConfirmDelivery: vi.fn(),
  toggleOnlineStatus: vi.fn(),
  getOwnerDashboardSnapshot: mocks.getOwnerDashboardSnapshot,
  getOrdersForOwner: mocks.getOrdersForOwner,
  getBatchRecommendations: mocks.getBatchRecommendations,
  getLostBatchAlerts: mocks.getLostBatchAlerts,
  getPendingReturnOrderIds: mocks.getPendingReturnOrderIds,
  combineAndDispatch: vi.fn(),
  combineHeldPair: vi.fn(),
  bookForRapido: vi.fn(),
  unbookRapido: vi.fn(),
  getRiderInfoById: mocks.getRiderInfoById,
  getWeeklyRiderPayouts: vi.fn(),
  confirmFoodReturn: mocks.confirmFoodReturn,
  forceCloseReturn: vi.fn(),
}));

vi.mock('@/app/actions/usageActions', () => ({
  getMonthlyUsage: mocks.getMonthlyUsage,
}));

vi.mock('@/app/actions/returnOtpActions', () => ({
  getOrderReturnOtp: mocks.getOrderReturnOtp,
}));

vi.mock('@/components/owner/RiderPanel', () => ({
  default: () => <div data-testid="rider-panel" />,
}));
vi.mock('@/components/owner/RapidoDispatch', () => ({
  default: () => <div />,
}));

import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';

const ANCHOR_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const READY_ID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const CANCELLED_ID = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';
const RIDER_ID = 'dddddddd-dddd-4ddd-dddd-dddddddddddd';

const usageData = {
  ordersUsed: 42,
  planId: 'starter',
  planName: 'Starter',
  priceINR: 999,
  includedOrders: 250,
  unlimited: false,
  overageOrders: 0,
  overageChargeINR: 0,
  priceLocked: false,
  planExpiry: '2027-03-31',
  licenseState: 'active' as const,
  daysUntilExpiry: 24,
  istDay: 15,
  istDaysInMonth: 30,
};

function makeOrder(overrides: Partial<OrderRecord> & { id: string }): OrderRecord {
  return {
    friendly_id: `GO-${overrides.id.slice(0, 4)}`,
    order_status: 'preparing',
    total_amount: 250,
    created_at: '2026-12-17T09:00:00.000Z',
    updated_at: '2026-12-17T09:00:00.000Z',
    items: [{ id: 'i1', name: 'Paneer', quantity: 1 }],
    customer_name: 'Test User',
    customer_phone: '9999999999',
    delivery_address: 'Test Address',
    lat: 24.8,
    lng: 85.0,
    rider_id: null,
    rider_phone: null,
    batch_id: null,
    distance_km: 2,
    duration_seconds: 600,
    prep_deadline: null,
    rider_accepted_at: null,
    food_ready_at: null,
    rider_started_at: null,
    delivered_at: null,
    rapido_booked_at: null,
    refund_status: null,
    payment_status: 'paid',
    payment_method: 'online',
    refunded_amount: null,
    cancellation_refund_amount: null,
    cancellation_stage: null,
    cancel_reason: null,
    customer_help_message: null,
    cancelled_by: null,
    deleted_at: null,
    restaurant_id: null,
    ...overrides,
  } as unknown as OrderRecord;
}

function snapshotData(
  overrides: Partial<OwnerDashboardSnapshotData> = {},
): OwnerDashboardSnapshotData {
  return {
    orders: [],
    recommendations: [],
    lostBatchAlerts: [],
    pendingReturnIds: [],
    usage: null,
    ...overrides,
  };
}

function orderRows(orders: OrderRecord[]): OwnerDashboardSnapshotData['orders'] {
  return orders as unknown as OwnerDashboardSnapshotData['orders'];
}

describe('OwnerDashboardClient consolidated snapshot reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchParams = new URLSearchParams();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.getOwnerDashboardSnapshot.mockResolvedValue({
      success: true,
      data: snapshotData(),
    });
    mocks.getOrderReturnOtp.mockResolvedValue({
      success: true,
      data: { otp: null, expiresAt: null, attempts: 0, lockedUntil: null },
    });
    mocks.getRiderInfoById.mockResolvedValue(null);
    mocks.acceptOrder.mockResolvedValue({ success: true });
    mocks.markFoodReady.mockResolvedValue({ success: true });
    mocks.confirmFoodReturn.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('mount makes one snapshot call including plan usage and renders all advisory sections', async () => {
    vi.useFakeTimers();
    const anchor = makeOrder({
      id: ANCHOR_ID,
      order_status: 'preparing',
      rider_id: RIDER_ID,
      customer_name: 'Anchor Customer',
    });
    const ready = makeOrder({
      id: READY_ID,
      order_status: 'ready',
      rider_id: null,
      customer_name: 'Ready Customer',
    });
    const cancelled = makeOrder({
      id: CANCELLED_ID,
      order_status: 'cancelled',
      customer_name: 'Return Customer',
    });
    mocks.getOwnerDashboardSnapshot.mockResolvedValue({
      success: true,
      data: snapshotData({
        recommendations: [
          {
            kind: 'combine',
            orderBId: READY_ID,
            riderId: RIDER_ID,
            riderName: 'Rider X',
            orderAId: ANCHOR_ID,
            tripKm: 2,
          },
        ],
        lostBatchAlerts: [
          {
            kind: 'merge',
            riderId: RIDER_ID,
            riderName: 'Rider X',
            orderAId: ANCHOR_ID,
            orderBId: READY_ID,
            tripKm: 2,
            soloA: 34,
            soloB: 39,
            tripEarning: 65,
          },
        ],
        pendingReturnIds: [CANCELLED_ID],
        usage: usageData,
      }),
    });

    render(
      <OwnerDashboardClient
        initialOrders={[anchor, ready, cancelled]}
        initialOnlineStatus={true}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledWith({
      query: undefined,
      includeOrders: false,
      includeUsage: true,
    });
    expect(mocks.getOrdersForOwner).not.toHaveBeenCalled();
    expect(mocks.getBatchRecommendations).not.toHaveBeenCalled();
    expect(mocks.getLostBatchAlerts).not.toHaveBeenCalled();
    expect(mocks.getPendingReturnOrderIds).not.toHaveBeenCalled();
    expect(mocks.getMonthlyUsage).not.toHaveBeenCalled();

    expect(screen.getByText('24 days left in your trial')).toBeInTheDocument();
    expect(screen.getByText(/Solo ₹34\+₹39 → Trip ₹65/)).toBeInTheDocument();
    expect(screen.getByText('Combine with Rider X')).toBeInTheDocument();
    expect(screen.getByText(/Food Returns \(1\)/)).toBeInTheDocument();
    expect(screen.getAllByText('Ready Customer').length).toBeGreaterThanOrEqual(1);
    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);
  });

  it('sends one mount snapshot call under React StrictMode', async () => {
    vi.useFakeTimers();
    render(
      <StrictMode>
        <OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);
  });

  it('each 15-second tick makes one combined snapshot call and updates orders', async () => {
    vi.useFakeTimers();
    const order1 = makeOrder({
      id: ANCHOR_ID,
      order_status: 'preparing',
      customer_name: 'Alice Initial',
      created_at: '2026-12-17T09:00:00.000Z',
      updated_at: '2026-12-17T09:00:00.000Z',
    });
    const order1Ready = makeOrder({
      id: ANCHOR_ID,
      order_status: 'ready',
      customer_name: 'Alice Initial',
      created_at: '2026-12-17T09:00:00.000Z',
      updated_at: '2026-12-17T09:05:00.000Z',
    });
    const order3New = makeOrder({
      id: READY_ID,
      order_status: 'preparing',
      customer_name: 'Charlie New',
      created_at: '2026-12-17T09:10:00.000Z',
      updated_at: '2026-12-17T09:10:00.000Z',
    });
    mocks.getOwnerDashboardSnapshot
      .mockResolvedValueOnce({ success: true, data: snapshotData() })
      .mockResolvedValueOnce({
        success: true,
        data: snapshotData({ orders: orderRows([order1Ready]) }),
      })
      .mockResolvedValueOnce({
        success: true,
        data: snapshotData({ orders: orderRows([order3New]) }),
      });

    render(<OwnerDashboardClient initialOrders={[order1]} initialOnlineStatus={true} />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });

    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(2);
    const tick1 = mocks.getOwnerDashboardSnapshot.mock.calls[1][0];
    expect(tick1).toEqual({
      query: undefined,
      updatedSince: expect.any(String),
      includeUsage: false,
    });
    expect(screen.getByText('ready')).toBeInTheDocument();
    expect(mocks.getOrdersForOwner).not.toHaveBeenCalled();
    expect(mocks.getBatchRecommendations).not.toHaveBeenCalled();
    expect(mocks.getLostBatchAlerts).not.toHaveBeenCalled();
    expect(mocks.getPendingReturnOrderIds).not.toHaveBeenCalled();
    expect(mocks.getMonthlyUsage).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });

    expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(3);
    const tick2 = mocks.getOwnerDashboardSnapshot.mock.calls[2][0];
    expect(Date.parse(tick2.updatedSince)).toBeGreaterThan(Date.parse(tick1.updatedSince));
    expect(screen.getByText('Charlie New')).toBeInTheDocument();
    expect(screen.getAllByText('Alice Initial')).toHaveLength(1);
  });

  it('skips snapshot ticks while hidden and refreshes immediately when visible again', async () => {
    vi.useFakeTimers();
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

      await act(async () => {
        await Promise.resolve();
      });
      expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);

      hiddenSpy.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });

      expect(mocks.getOwnerDashboardSnapshot).toHaveBeenCalledTimes(2);
      expect(mocks.getOwnerDashboardSnapshot.mock.calls[1][0]).toEqual({
        query: undefined,
        updatedSince: undefined,
        includeUsage: false,
      });
      expect(mocks.getOrdersForOwner).not.toHaveBeenCalled();
      expect(mocks.getBatchRecommendations).not.toHaveBeenCalled();
      expect(mocks.getLostBatchAlerts).not.toHaveBeenCalled();
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it('passes the active search query through mount and tick snapshot calls', async () => {
    vi.useFakeTimers();
    searchParams = new URLSearchParams('q=999');
    const searched = makeOrder({
      id: ANCHOR_ID,
      customer_name: 'Matching Customer',
      updated_at: '2026-12-17T09:00:00.000Z',
    });
    render(
      <OwnerDashboardClient initialOrders={[searched]} initialOnlineStatus={true} />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.getOwnerDashboardSnapshot.mock.calls[0][0].query).toBe('999');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.getOwnerDashboardSnapshot.mock.calls[1][0]).toEqual({
      query: '999',
      updatedSince: expect.any(String),
      includeUsage: false,
    });
  });

  it('keeps optimistic accept and mark-ready behavior after the snapshot refactor', async () => {
    const confirmed = makeOrder({
      id: ANCHOR_ID,
      order_status: 'confirmed',
      customer_name: 'Confirm Me',
    });
    const preparing = makeOrder({
      id: READY_ID,
      order_status: 'preparing',
      customer_name: 'Cook Me',
    });

    render(
      <OwnerDashboardClient
        initialOrders={[confirmed, preparing]}
        initialOnlineStatus={true}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('button', { name: /accept order/i }));
    await waitFor(() => expect(mocks.acceptOrder).toHaveBeenCalledWith(ANCHOR_ID));
    await waitFor(() => expect(screen.queryByText('Confirm Me')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /food ready/i }));
    await waitFor(() => expect(mocks.markFoodReady).toHaveBeenCalledWith(READY_ID));
    expect(screen.getByText('Cook Me')).toBeInTheDocument();
  });

  it('refreshes pending returns after a return is confirmed', async () => {
    const cancelled = makeOrder({
      id: CANCELLED_ID,
      order_status: 'cancelled',
      customer_name: 'Return Customer',
    });
    mocks.getOwnerDashboardSnapshot
      .mockResolvedValueOnce({
        success: true,
        data: snapshotData({ pendingReturnIds: [CANCELLED_ID] }),
      })
      .mockResolvedValueOnce({
        success: true,
        data: snapshotData({ pendingReturnIds: [] }),
      });

    render(
      <OwnerDashboardClient initialOrders={[cancelled]} initialOnlineStatus={true} />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const foodReturns = screen.getByText(/Food Returns/i).closest('section') as HTMLElement;
    fireEvent.click(within(foodReturns).getByText('Confirm food returned'));

    await waitFor(() => expect(mocks.confirmFoodReturn).toHaveBeenCalledWith(CANCELLED_ID, {}));
    await waitFor(() =>
      expect(mocks.getOwnerDashboardSnapshot).toHaveBeenLastCalledWith({
        includeOrders: false,
        includeRecommendations: false,
        includeLostBatchAlerts: false,
        includeUsage: false,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/Food Returns/i)).not.toBeInTheDocument(),
    );
  });
});
