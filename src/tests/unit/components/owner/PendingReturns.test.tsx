import { render, screen, waitFor, act, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CancelledOrdersPage } from '@/lib/cancelledOrdersRead';
import type { OrderRecord } from '@/types/orders';
import { toOrderRecord } from '@/types/orders';
import type { OrderRow } from '@/types/orders';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ push: vi.fn() }),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/app/actions/returnOtpActions', () => ({
  getOrderReturnOtp: vi.fn(),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: vi.fn(),
  markFoodReady: vi.fn(),
  dispatchOrder: vi.fn(),
  markDeliveredByOwner: vi.fn(),
  toggleOnlineStatus: vi.fn(),
  getOrdersForOwner: vi.fn(() => Promise.resolve({ success: true, data: [] })),
  getBatchRecommendations: vi.fn(() => Promise.resolve({ success: true, data: [] })),
  getLostBatchAlerts: vi.fn(() => Promise.resolve({ success: true, data: [] })),
  combineAndDispatch: vi.fn(),
  combineHeldPair: vi.fn(),
  bookForRapido: vi.fn(),
  unbookRapido: vi.fn(),
  getPendingReturnOrderIds: vi.fn(() => Promise.resolve({ success: true, data: [] })),
  confirmFoodReturn: vi.fn().mockResolvedValue({ success: true }),
  forceCloseReturn: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/app/actions/ownerOrderCancelActions', () => ({
  cancelOrderByOwner: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
}));

vi.mock('@/components/owner/RiderPayoutsPanel', () => ({
  default: () => <div data-testid="rider-payouts" />,
}));
vi.mock('@/components/owner/PlanUsageBanner', () => ({
  default: () => null,
}));

import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';
import { getPendingReturnOrderIds } from '@/app/actions/ownerActions';
import { getOrderReturnOtp } from '@/app/actions/returnOtpActions';

function makeOrder(overrides: Partial<OrderRow> & { id: string }): OrderRecord {
  return toOrderRecord({
    friendly_id: `GO-${overrides.id.slice(0, 4)}`,
    order_status: 'cancelled',
    total_amount: 250,
    created_at: '2026-12-24T09:00:00.000Z',
    updated_at: '2026-12-24T09:05:00.000Z',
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
    cancellation_refund_amount: 250,
    cancellation_stage: 1,
    cancel_reason: 'Customer changed mind',
    customer_help_message: null,
    cancelled_by: 'customer',
    deleted_at: null,
    restaurant_id: null,
    ...overrides,
  } as unknown as OrderRow);
}

function makeCancelledPage(
  order: OrderRecord,
  overrides: Partial<CancelledOrdersPage> = {},
): CancelledOrdersPage {
  return {
    orders: [
      {
        ...order,
        riders: order.rider_id ? { name: 'Amit Kumar', phone: '999352681' } : null,
      },
    ],
    linkedOrder: null,
    highlightedId: null,
    returns: {
      [order.id]: {
        order_id: order.id,
        status: 'pending',
        created_at: '2026-12-24T09:10:00.000Z',
        confirmed_by: null,
        handed_back_at: null,
        force_closed_at: null,
        penalty_amount: null,
        penalty_reason: null,
      },
    },
    query: '',
    page: 1,
    nextPage: null,
    ...overrides,
  };
}

const fetchMock = vi.fn();

function stubSnapshot(pendingReturnIds: string[] = []) {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).startsWith('/api/admin/dashboard-snapshot')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            orders: [],
            recommendations: [],
            lostBatchAlerts: [],
            pendingReturnIds,
            usage: null,
            cancelledFingerprint: 'fp-1',
          },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: [] }),
    });
  });
}

describe('PendingReturns — handoff cards live only in Cancelled (#196, #199)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    stubSnapshot([]);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getOrderReturnOtp).mockResolvedValue({
      success: true,
      data: { otp: '4821', expiresAt: new Date(Date.now() + 60_000).toISOString(), attempts: 0, lockedUntil: null },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders pending-return cancelled orders in the Cancelled tab with handoff controls and no separate Food Returns section', async () => {
    const orderA = makeOrder({
      id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      order_status: 'cancelled',
      rider_id: 'rider-1',
    });
    stubSnapshot([orderA.id]);

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage(orderA)}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Cancelled' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/dashboard-snapshot?includeOrders=0&includeReturns=0&includeUsage=1',
        expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
      ),
    );
    expect(getPendingReturnOrderIds).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText(/Food Returns/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Cancelled \(1\)/i)).toBeInTheDocument();
    expect(screen.getAllByTestId('cancelled-order-card')).toHaveLength(1);
    expect(screen.getByText('Confirm food returned')).toBeInTheDocument();
    expect(screen.getByTestId('cancelled-rider-status')).toHaveTextContent(
      'Rider: Amit Kumar (999352681) • Returning items',
    );
  });

  it('does not render pending return controls on active cards; Current Orders and Cancelled are separate tabs', async () => {
    const orderB = makeOrder({
      id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
      order_status: 'preparing',
      rapido_booked_at: null,
    });
    const cancelled = makeOrder({
      id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      order_status: 'cancelled',
      rider_id: 'rider-1',
    });
    stubSnapshot([orderB.id]);

    render(
      <OwnerDashboardClient
        initialOrders={[orderB]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage(cancelled)}
      />,
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/dashboard-snapshot?includeOrders=0&includeReturns=0&includeUsage=1',
        expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.queryByText(/Food Returns/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Confirm food returned')).not.toBeInTheDocument();
    expect(screen.queryByText(/Dispatcher/i)).not.toBeInTheDocument();
    expect(document.getElementById('cancelled-orders-section')).toBeNull();

    const currentSection = document.getElementById('current-orders-section') as HTMLElement;
    expect(within(currentSection).getAllByText(/Test User/).length).toBeGreaterThanOrEqual(1);
    expect(within(currentSection).getByText(/Pan?eer|Paneer/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Cancelled' }));

    expect(screen.queryByRole('heading', { name: 'Current Orders' })).not.toBeInTheDocument();
    expect(document.getElementById('current-orders-section')).toBeNull();
    const cancelledSection = document.getElementById('cancelled-orders-section') as HTMLElement;
    expect(within(cancelledSection).getAllByText(/Test User/).length).toBeGreaterThanOrEqual(1);
    expect(within(cancelledSection).getByText('Confirm food returned')).toBeInTheDocument();
    expect(screen.getAllByText('Confirm food returned')).toHaveLength(1);
  });

  it('renders the single Return Code from getOrderReturnOtp in the cancelled card without removed attempt text', async () => {
    vi.mocked(getOrderReturnOtp).mockResolvedValue({
      success: true,
      data: { otp: '4821', expiresAt: new Date(Date.now() + 60_000).toISOString(), attempts: 1, lockedUntil: null },
    });
    const cancelled = makeOrder({
      id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      order_status: 'cancelled',
      rider_id: 'rider-1',
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage(cancelled)}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Cancelled' }));

    expect(await screen.findByTestId('return-otp-code')).toHaveTextContent('4821');
    expect(screen.getByText('Return Code:')).toBeInTheDocument();
    expect(screen.queryByText(/Wrong attempts/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/RET-/i)).not.toBeInTheDocument();
  });
});
