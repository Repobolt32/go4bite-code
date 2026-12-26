import React from 'react';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CancelledOrder, CancelledOrdersPage } from '@/lib/cancelledOrdersRead';
import type { CompletedOrder, CompletedOrdersPage } from '@/lib/completedOrdersRead';
import { toOrderRecord, type OrderRow } from '@/types/orders';

const mocks = vi.hoisted(() => ({
  toastPush: vi.fn(),
  fetchMock: vi.fn(),
  searchParams: new URLSearchParams(),
  cancelOrderByOwner: vi.fn(),
  confirmFoodReturn: vi.fn(),
  forceCloseReturn: vi.fn(),
  getOrderReturnOtp: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ push: mocks.toastPush }),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/printing/client', () => ({
  printReceipt: vi.fn(),
  canPrint: () => false,
  PRINT_SKIPPED: 'PRINT_SKIPPED_NO_ELECTRON',
}));

vi.mock('@/components/owner/PlanUsageBanner', () => ({
  default: () => null,
}));

vi.mock('@/components/admin/ReportRangePicker', () => ({
  default: ({
    onRangeSelect,
  }: {
    onRangeSelect: (range: { start: string; end: string }) => void;
  }) => (
    <button
      type="button"
      data-testid="mock-range-picker"
      onClick={() => onRangeSelect({ start: '2026-12-01', end: '2026-12-07' })}
    >
      Mock range
    </button>
  ),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: vi.fn().mockResolvedValue({ success: true }),
  markFoodReady: vi.fn().mockResolvedValue({ success: true }),
  dispatchOrder: vi.fn().mockResolvedValue({ success: true }),
  markDeliveredByOwner: vi.fn().mockResolvedValue({ success: true }),
  ownerConfirmDelivery: vi.fn().mockResolvedValue({ success: true }),
  toggleOnlineStatus: vi.fn().mockResolvedValue({ success: true }),
  combineAndDispatch: vi.fn().mockResolvedValue({ success: true, data: {} }),
  combineHeldPair: vi.fn().mockResolvedValue({ success: true, data: {} }),
  bookForRapido: vi.fn().mockResolvedValue({ success: true }),
  unbookRapido: vi.fn().mockResolvedValue({ success: true }),
  confirmFoodReturn: mocks.confirmFoodReturn,
  forceCloseReturn: mocks.forceCloseReturn,
}));

vi.mock('@/app/actions/returnOtpActions', () => ({
  getOrderReturnOtp: mocks.getOrderReturnOtp,
}));

vi.mock('@/app/actions/ownerOrderCancelActions', () => ({
  cancelOrderByOwner: mocks.cancelOrderByOwner,
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
}));

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,QRDATA'),
  },
}));

import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';

function makeOrderRow(overrides: Partial<OrderRow> & { id: string }): OrderRow {
  return {
    friendly_id: `#ORD-${overrides.id.slice(0, 4)}`,
    customer_name: `Customer ${overrides.id.slice(0, 4)}`,
    customer_phone: '9876543210',
    delivery_address: '12 MG Road',
    order_status: 'preparing',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 220,
    items: [{ name: 'Paneer Bowl', quantity: 1, price: 220 }],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    rider_id: null,
    rider_phone: null,
    batch_id: null,
    ...overrides,
  } as unknown as OrderRow;
}

function makeCancelledOrder(
  id: string,
  overrides: Partial<CancelledOrder> = {},
): CancelledOrder {
  return {
    id,
    friendly_id: `#ORD-${id.slice(0, 4)}`,
    order_status: 'cancelled',
    created_at: '2026-12-24T09:00:00.000Z',
    updated_at: '2026-12-24T09:05:00.000Z',
    customer_name: `Cancelled ${id.slice(0, 4)}`,
    customer_phone: '9000000001',
    delivery_address: '21 Park Ave',
    items: [{ id: 'i1', name: 'Idli', quantity: 2, price: 60 }],
    total_amount: 150,
    delivery_fee: 30,
    payment_method: 'online',
    payment_status: 'requires_refund',
    refund_status: 'pending',
    refunded_amount: null,
    cancelled_by: 'customer',
    cancel_reason: 'Took too long',
    customer_help_message: null,
    cancellation_stage: 1,
    cancellation_refund_amount: 150,
    rider_id: 'rider-1',
    rider_phone: '999352681',
    riders: { name: 'Amit Kumar', phone: '999352681' },
    ...overrides,
  };
}

function makePendingReturn(orderId: string, createdAt = '2026-12-24T09:10:00.000Z') {
  return {
    order_id: orderId,
    status: 'pending',
    created_at: createdAt,
    confirmed_by: null,
    handed_back_at: null,
    force_closed_at: null,
    penalty_amount: null,
    penalty_reason: null,
  };
}

function makeCancelledPage(
  orders: CancelledOrder[],
  overrides: Partial<CancelledOrdersPage> = {},
): CancelledOrdersPage {
  return {
    orders,
    linkedOrder: null,
    highlightedId: null,
    returns: {},
    query: '',
    page: 1,
    nextPage: null,
    ...overrides,
  };
}

function makeCompletedOrder(id: string, overrides: Partial<CompletedOrder> = {}): CompletedOrder {
  return {
    id,
    friendly_id: `ORD-${id.slice(0, 4)}`,
    order_status: 'delivered',
    created_at: '2026-12-21T09:00:00.000Z',
    delivered_at: '2026-12-21T09:40:00.000Z',
    auto_completed_at: null,
    customer_name: `Delivered ${id.slice(0, 4)}`,
    customer_phone: '9876543210',
    delivery_address: '10 Main St',
    items: [{ id: 'i1', name: 'Dosa', quantity: 2, price: 80 }],
    total_amount: 200,
    payment_method: 'online',
    payment_status: 'paid',
    refund_status: null,
    refunded_amount: null,
    cancelled_by: null,
    cancellation_refund_amount: null,
    cancellation_stage: null,
    rider_id: 'rider-1',
    rider_phone: '9111111111',
    manual_dispatch: false,
    delivery_override_at: null,
    riders: { name: 'Ravi', phone: '9111111111' },
    ...overrides,
  };
}

function makeCompletedPage(
  orders: CompletedOrder[],
  overrides: Partial<CompletedOrdersPage> = {},
): CompletedOrdersPage {
  return {
    orders,
    query: '',
    page: 1,
    nextPage: null,
    start: '2026-12-18',
    end: '2026-12-24',
    ...overrides,
  };
}

function jsonOk(data: unknown) {
  return Promise.resolve({
    ok: true,
    json: async () => ({ success: true, data }),
  });
}

function ordersCalls(predicate: (u: URL) => boolean = () => true) {
  return mocks.fetchMock.mock.calls.filter(([url]) => {
    if (!String(url).startsWith('/api/admin/orders')) return false;
    return predicate(new URL(String(url), 'http://localhost'));
  });
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const defaultSnapshot = {
  orders: [],
  recommendations: [],
  lostBatchAlerts: [],
  pendingReturnIds: [],
  usage: null,
  cancelledFingerprint: 'fp-1',
};

describe('OwnerDashboardClient redesign (#195, #196, #201, #203)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.searchParams = new URLSearchParams();
    mocks.fetchMock.mockReset();
    vi.stubGlobal('fetch', mocks.fetchMock);
    mocks.cancelOrderByOwner.mockResolvedValue({ success: true });
    mocks.confirmFoodReturn.mockResolvedValue({ success: true });
    mocks.forceCloseReturn.mockResolvedValue({ success: true });
    mocks.getOrderReturnOtp.mockResolvedValue({
      success: true,
      data: {
        otp: '4821',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        attempts: 0,
        lockedUntil: null,
      },
    });
    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders') return jsonOk(makeCancelledPage([]));
      return jsonOk(null);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('renders one Current Orders section with all active statuses on Orders tab and Cancelled cards on their own tab, no Food Returns', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders');
    const confirmed = toOrderRecord(makeOrderRow({ id: 'a1111111-1111-4111-8111-111111111111', order_status: 'confirmed', created_at: '2020-01-01T00:00:00.000Z' }));
    const preparing = toOrderRecord(makeOrderRow({ id: 'a2222222-2222-4222-8222-222222222222', order_status: 'preparing' }));
    const ready = toOrderRecord(makeOrderRow({ id: 'a3333333-3333-4333-8333-333333333333', order_status: 'ready' }));
    const dispatched = toOrderRecord(makeOrderRow({ id: 'a4444444-4444-4444-8444-444444444444', order_status: 'out_for_delivery', rider_id: 'rider-1' }));
    const cancelledOrder = makeCancelledOrder('c5555555-5555-4555-8555-555555555555');

    render(
      <OwnerDashboardClient
        initialOrders={[confirmed, preparing, ready, dispatched]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([cancelledOrder], {
          returns: { [cancelledOrder.id]: makePendingReturn(cancelledOrder.id) },
        })}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Dispatched Orders/i })).not.toBeInTheDocument();
    expect(document.getElementById('dispatched-orders-section')).toBeNull();
    expect(screen.queryByText(/Cancelled \(1\)/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Food Returns/i)).not.toBeInTheDocument();
    expect(document.getElementById('cancelled-orders-section')).toBeNull();

    const currentSection = document.getElementById('current-orders-section') as HTMLElement;
    for (const order of [confirmed, preparing, ready, dispatched]) {
      expect(currentSection.textContent).toContain(order.customer_name);
    }
    expect(screen.queryByTestId('cancelled-order-card')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Cancelled' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByRole('heading', { name: 'Current Orders' })).not.toBeInTheDocument();
    expect(document.getElementById('current-orders-section')).toBeNull();
    expect(screen.getByText(/Cancelled \(1\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Food Returns/i)).not.toBeInTheDocument();
    expect(screen.getAllByTestId('cancelled-order-card')).toHaveLength(1);
    const cancelledSection = document.getElementById('cancelled-orders-section') as HTMLElement;
    expect(within(cancelledSection).getAllByText(/Cancelled c555/).length).toBeGreaterThanOrEqual(1);
  });

  it('poll reconciles the full active list so orders that leave the active set disappear without a fingerprint change', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders');
    const stayingRow = makeOrderRow({
      id: 'a1111111-1111-4111-8111-111111111111',
      order_status: 'ready',
      customer_name: 'Staying Order',
    });
    const staying = toOrderRecord(stayingRow);
    const leaving = toOrderRecord(
      makeOrderRow({
        id: 'a2222222-2222-4222-8222-222222222222',
        order_status: 'preparing',
        customer_name: 'Leaving Order',
      }),
    );

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        // Fingerprint stays identical: reconciliation must not depend on it.
        return jsonOk({ ...defaultSnapshot, orders: [stayingRow] });
      }
      return jsonOk(makeCancelledPage([]));
    });

    render(
      <OwnerDashboardClient
        initialOrders={[leaving, staying]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.getByText('Leaving Order')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.getByText('Staying Order')).toBeInTheDocument();
    expect(screen.queryByText('Leaving Order')).not.toBeInTheDocument();

    const snapshotUrls = mocks.fetchMock.mock.calls
      .filter(([url]) => String(url).startsWith('/api/admin/dashboard-snapshot'))
      .map(([url]) => new URL(String(url), 'http://localhost'));
    expect(snapshotUrls).toHaveLength(2);
    expect(snapshotUrls[1].searchParams.get('since')).toBeNull();
    expect(snapshotUrls[1].searchParams.get('includeReturns')).toBe('0');
  });

  it('fingerprint polling: unchanged fingerprint does not refetch cancelled; changed fingerprint and visibility refresh do', async () => {
    vi.useFakeTimers();
    mocks.searchParams = new URLSearchParams('view=cancelled');
    window.history.replaceState(null, '', '/admin/orders?view=cancelled');
    let fingerprint = 'fp-1';
    const initialCancelled = makeCancelledOrder('c1111111-1111-4111-8111-111111111111');
    const refreshed = makeCancelledOrder('c2222222-2222-4222-8222-222222222222', {
      customer_name: 'Newly Cancelled',
      riders: null,
      rider_id: null,
    });

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk({ ...defaultSnapshot, cancelledFingerprint: fingerprint });
      }
      if (u.pathname === '/api/admin/orders' && u.searchParams.get('view') === 'cancelled') {
        return jsonOk(makeCancelledPage([refreshed]));
      }
      return jsonOk(makeCancelledPage([]));
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([initialCancelled])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'cancelled')).toHaveLength(0);

    // Unchanged fingerprint tick → no cancelled read.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'cancelled')).toHaveLength(0);

    // Changed fingerprint on next tick → refetch cancelled read.
    fingerprint = 'fp-2';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'cancelled')).toHaveLength(1);
    expect(screen.getByText(/Newly Cancelled/)).toBeInTheDocument();

    // Visibility refresh refetches cancelled even with unchanged fingerprint.
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'cancelled')).toHaveLength(2);
  });

  it('cancelled search debounces, aborts stale requests, uses cancelled_q independently, and clear restores unresolved', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders?q=ActiveFilter&view=cancelled');
    mocks.searchParams = new URLSearchParams('q=ActiveFilter&view=cancelled');
    const active = toOrderRecord(makeOrderRow({ id: 'a1111111-1111-4111-8111-111111111111', customer_name: 'Active Order' }));
    const initialCancelled = makeCancelledOrder('c1111111-1111-4111-8111-111111111111', { customer_name: 'Unresolved Default' });
    const priyaMatch = makeCancelledOrder('c2222222-2222-4222-8222-222222222222', {
      customer_name: 'Priya Match',
      payment_status: 'refunded',
      refund_status: 'refunded',
      refunded_amount: 150,
    });

    let firstSignal: AbortSignal | undefined;
    let firstResolve: ((v: unknown) => void) | undefined;

    mocks.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders') {
        const q = u.searchParams.get('cancelled_q');
        if (q === 'P') {
          firstSignal = init?.signal ?? undefined;
          return new Promise((resolve) => {
            firstResolve = resolve;
          });
        }
        if (q === 'Priya') {
          return jsonOk(makeCancelledPage([priyaMatch], { query: 'Priya' }));
        }
        return jsonOk(makeCancelledPage([initialCancelled]));
      }
      return jsonOk(null);
    });

    render(
      <OwnerDashboardClient
        initialOrders={[active]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([initialCancelled])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const input = screen.getByTestId('cancelled-search-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'P' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(ordersCalls((u) => u.searchParams.get('cancelled_q') === 'P')).toHaveLength(1);
    expect(firstSignal?.aborted).toBe(false);

    // Typing again aborts the stale in-flight request and starts the new debounce.
    fireEvent.change(input, { target: { value: 'Priya' } });
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const priyaCalls = ordersCalls((u) => u.searchParams.get('cancelled_q') === 'Priya');
    expect(priyaCalls).toHaveLength(1);
    expect(priyaCalls[0][0]).not.toContain('q=ActiveFilter');
    expect(screen.getByText(/Priya Match/)).toBeInTheDocument();
    expect(screen.queryByText('Active Order')).not.toBeInTheDocument();

    // Clear restores unresolved-only membership with no cancelled_q.
    fireEvent.click(screen.getByTestId('cancelled-search-clear'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const clearCalls = ordersCalls((u) => !u.searchParams.has('cancelled_q'));
    expect(clearCalls.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Unresolved Default/)).toBeInTheDocument();
    expect(screen.queryByText(/Priya Match/)).not.toBeInTheDocument();
    expect((input as HTMLInputElement).value).toBe('');

    // A hanging first request can be resolved late without corrupting state.
    await act(async () => {
      firstResolve?.({
        ok: true,
        json: async () => ({ success: true, data: makeCancelledPage([initialCancelled]) }),
      });
      await Promise.resolve();
    });
    expect(screen.getByText(/Unresolved Default/)).toBeInTheDocument();
  });

  it('preserves the typed cancelled search across poll-driven cancelled refreshes', async () => {
    vi.useFakeTimers();
    mocks.searchParams = new URLSearchParams('view=cancelled');
    window.history.replaceState(null, '', '/admin/orders?view=cancelled');
    let fingerprint = 'fp-1';
    const match = makeCancelledOrder('c2222222-2222-4222-8222-222222222222', {
      customer_name: 'Priya Match',
    });

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk({ ...defaultSnapshot, cancelledFingerprint: fingerprint });
      }
      if (u.pathname === '/api/admin/orders') {
        if (u.searchParams.get('cancelled_q') === 'Priya') {
          return jsonOk(makeCancelledPage([match], { query: 'Priya' }));
        }
        return jsonOk(makeCancelledPage([]));
      }
      return jsonOk(null);
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const input = screen.getByTestId('cancelled-search-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Priya' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getByText(/Priya Match/)).toBeInTheDocument();

    fingerprint = 'fp-2';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const priyaCalls = ordersCalls((u) => u.searchParams.get('cancelled_q') === 'Priya');
    expect(priyaCalls.length).toBeGreaterThanOrEqual(2);
    expect((screen.getByTestId('cancelled-search-input') as HTMLInputElement).value).toBe('Priya');
    expect(screen.getByText(/Priya Match/)).toBeInTheDocument();
  });

  it('owner cancel removes the order from active sections, refreshes cancelled, and surfaces success', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders');
    const order = toOrderRecord(
      makeOrderRow({ id: 'a1111111-1111-4111-8111-111111111111', order_status: 'preparing', customer_name: 'Cancel Me' }),
    );
    const cancelledAfter = makeCancelledOrder(order.id, {
      customer_name: 'Cancel Me',
      cancelled_by: 'owner',
      cancel_reason: 'Out of stock',
      payment_status: 'refund_processing',
      refund_status: null,
      riders: null,
      rider_id: null,
    });

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders' && u.searchParams.get('view') === 'cancelled') {
        return jsonOk(makeCancelledPage([cancelledAfter]));
      }
      return jsonOk(null);
    });

    render(
      <OwnerDashboardClient
        initialOrders={[order]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.getByText('Cancel Me')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('owner-cancel-button'));
    fireEvent.change(screen.getByTestId('owner-cancel-reason'), { target: { value: 'Out of stock' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('owner-cancel-confirm'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.cancelOrderByOwner).toHaveBeenCalledWith(
      'a1111111-1111-4111-8111-111111111111',
      'Out of stock',
    );
    expect(screen.queryByTestId('owner-cancel-button')).not.toBeInTheDocument();
    expect(ordersCalls((u) => u.searchParams.get('view') === 'cancelled').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('cancelled-order-card')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Cancelled' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('cancelled-order-card')).toHaveAttribute('data-case', '2');
    expect(mocks.toastPush).toHaveBeenCalledWith('Order cancelled', 'success');
  });

  it('return resolution refreshes the cancelled read and the card follows membership/refund status', async () => {
    vi.useFakeTimers();
    mocks.searchParams = new URLSearchParams('view=cancelled');
    window.history.replaceState(null, '', '/admin/orders?view=cancelled');
    const pending = makeCancelledOrder('c1111111-1111-4111-8111-111111111111', {
      customer_name: 'Handoff Customer',
    });
    const afterClosure = makeCancelledOrder(pending.id, {
      customer_name: 'Handoff Customer',
      payment_status: 'refund_processing',
      riders: null,
      rider_id: null,
    });

    let resolved = false;
    mocks.confirmFoodReturn.mockImplementation(async () => {
      resolved = true;
      return { success: true };
    });
    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders' && u.searchParams.get('view') === 'cancelled') {
        return jsonOk(
          makeCancelledPage([afterClosure], {
            returns: resolved
              ? {
                  [pending.id]: {
                    ...makePendingReturn(pending.id),
                    status: 'confirmed',
                    confirmed_by: 'owner',
                  },
                }
              : { [pending.id]: makePendingReturn(pending.id) },
          }),
        );
      }
      return jsonOk(null);
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([pending], {
          returns: { [pending.id]: makePendingReturn(pending.id) },
        })}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Confirm food returned' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm food returned' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.confirmFoodReturn).toHaveBeenCalledWith(pending.id, {});
    expect(ordersCalls((u) => u.searchParams.get('view') === 'cancelled').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('button', { name: 'Confirm food returned' })).not.toBeInTheDocument();
    expect(screen.getByTestId('cancelled-order-card')).toHaveAttribute('data-case', '2');
    expect(screen.getByTestId('cancelled-status-pill')).toHaveTextContent('CANCELLED');
  });

  it('drops stale All Orders load-more responses when search or range changes', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders');
    const initialOrder = makeCompletedOrder('d1111111-1111-4111-8111-111111111111', {
      customer_name: 'Delivered Initial',
    });
    const rangeOrder = makeCompletedOrder('d2222222-2222-4222-8222-222222222222', {
      customer_name: 'Delivered Range',
    });
    const searchOrder = makeCompletedOrder('d3333333-3333-4333-8333-333333333333', {
      customer_name: 'Delivered Search',
    });
    const staleRangePage = makeCompletedOrder('d4444444-4444-4444-8444-444444444444', {
      customer_name: 'Stale Range Page',
    });
    const staleSearchPage = makeCompletedOrder('d5555555-5555-4555-8555-555555555555', {
      customer_name: 'Stale Search Page',
    });

    let loadMoreCalls = 0;
    let firstAbort: AbortSignal | undefined;
    let secondAbort: AbortSignal | undefined;
    let resolveFirst: ((value: unknown) => void) | null = null;
    let resolveSecond: ((value: unknown) => void) | null = null;

    mocks.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders') {
        if (u.searchParams.get('view') !== 'all') return jsonOk(makeCancelledPage([]));
        if (u.searchParams.get('page') === '2') {
          loadMoreCalls += 1;
          if (loadMoreCalls === 1) {
            firstAbort = init?.signal ?? undefined;
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          secondAbort = init?.signal ?? undefined;
          return new Promise((resolve) => {
            resolveSecond = resolve;
          });
        }
        if (u.searchParams.get('q') === 'New') {
          return jsonOk(makeCompletedPage([searchOrder], { query: 'New', nextPage: null }));
        }
        if (u.searchParams.get('start') === '2026-12-01') {
          return jsonOk(
            makeCompletedPage([rangeOrder], {
              nextPage: 2,
              start: '2026-12-01',
              end: '2026-12-07',
            }),
          );
        }
        return jsonOk(makeCompletedPage([initialOrder], { nextPage: 2 }));
      }
      return jsonOk(makeCancelledPage([]));
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'All Orders' }));
    await flushPromises();
    expect(screen.getByText('Delivered Initial')).toBeInTheDocument();

    // Start load more, then change range before it resolves.
    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadMoreCalls).toBe(1);
    expect(firstAbort?.aborted).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByTestId('mock-range-picker'));
      await Promise.resolve();
    });
    await flushPromises();
    expect(firstAbort?.aborted).toBe(true);
    expect(screen.getByText('Delivered Range')).toBeInTheDocument();

    await act(async () => {
      resolveFirst?.({
        ok: true,
        json: async () => ({
          success: true,
          data: makeCompletedPage([staleRangePage], { page: 2, nextPage: null }),
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale Range Page')).not.toBeInTheDocument();
    expect(screen.getByText('Delivered Range')).toBeInTheDocument();

    // Start another load more, then change search before it resolves.
    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadMoreCalls).toBe(2);
    expect(secondAbort?.aborted).toBe(false);

    await act(async () => {
      fireEvent.change(screen.getByTestId('all-orders-search-input'), {
        target: { value: 'New' },
      });
      await Promise.resolve();
    });
    expect(secondAbort?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await flushPromises();
    expect(screen.getByText('Delivered Search')).toBeInTheDocument();

    await act(async () => {
      resolveSecond?.({
        ok: true,
        json: async () => ({
          success: true,
          data: makeCompletedPage([staleSearchPage], { query: 'New', page: 2, nextPage: null }),
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale Search Page')).not.toBeInTheDocument();
    expect(screen.getByText('Delivered Search')).toBeInTheDocument();
  });

  it('drops stale cancelled load-more responses when the search changes', async () => {
    vi.useFakeTimers();
    mocks.searchParams = new URLSearchParams('view=cancelled');
    window.history.replaceState(null, '', '/admin/orders?view=cancelled');
    const initialCancelled = makeCancelledOrder('c1111111-1111-4111-8111-111111111111', {
      customer_name: 'Cancelled Initial',
    });
    const searchCancelled = makeCancelledOrder('c2222222-2222-4222-8222-222222222222', {
      customer_name: 'Cancelled Search',
    });
    const stalePageOrder = makeCancelledOrder('c3333333-3333-4333-8333-333333333333', {
      customer_name: 'Stale Cancelled Page',
    });

    let loadMoreAbort: AbortSignal | undefined;
    let resolveLoadMore: ((value: unknown) => void) | null = null;

    mocks.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders') {
        if (u.searchParams.get('cancelled_q') === 'Unresolved') {
          return jsonOk(makeCancelledPage([searchCancelled], { query: 'Unresolved' }));
        }
        if (u.searchParams.get('page') === '2') {
          loadMoreAbort = init?.signal ?? undefined;
          return new Promise((resolve) => {
            resolveLoadMore = resolve;
          });
        }
        return jsonOk(makeCancelledPage([initialCancelled], { nextPage: 2 }));
      }
      return jsonOk(null);
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([initialCancelled], { nextPage: 2 })}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(/Cancelled Initial/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadMoreAbort?.aborted).toBe(false);

    fireEvent.change(screen.getByTestId('cancelled-search-input'), {
      target: { value: 'Unresolved' },
    });
    expect(loadMoreAbort?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await flushPromises();
    expect(screen.getByText(/Cancelled Search/)).toBeInTheDocument();

    await act(async () => {
      resolveLoadMore?.({
        ok: true,
        json: async () => ({
          success: true,
          data: makeCancelledPage([stalePageOrder], { page: 2, nextPage: null }),
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText(/Stale Cancelled Page/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Cancelled Initial/)).not.toBeInTheDocument();
    expect(screen.getByText(/Cancelled Search/)).toBeInTheDocument();
  });

  it('All Orders is lazy, never fetched or polled on the live Orders view, then fetches search, range, load more, and renders read-only', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders');
    const page1 = makeCompletedOrder('d1111111-1111-4111-8111-111111111111', {
      customer_name: 'Delivered Asha',
    });
    const page2 = makeCompletedOrder('d2222222-2222-4222-8222-222222222222', {
      customer_name: 'Delivered Page Two',
    });
    const searchHit = makeCompletedOrder('d3333333-3333-4333-8333-333333333333', {
      customer_name: 'Delivered Search Hit',
    });

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders') {
        if (u.searchParams.get('view') !== 'all') return jsonOk(makeCancelledPage([]));
        if (u.searchParams.get('page') === '2') {
          return jsonOk(makeCompletedPage([page2], { page: 2, nextPage: null }));
        }
        if (u.searchParams.get('start') === '2026-12-01') {
          return jsonOk(
            makeCompletedPage([page1], {
              query: 'Asha',
              nextPage: 2,
              start: '2026-12-01',
              end: '2026-12-07',
            }),
          );
        }
        if (u.searchParams.get('q') === 'Asha') {
          return jsonOk(makeCompletedPage([searchHit], { query: 'Asha', nextPage: 2 }));
        }
        return jsonOk(makeCompletedPage([page1], { nextPage: 2 }));
      }
      return jsonOk(null);
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Not fetched on mount or on poll ticks while the live Orders view is showing.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'all')).toHaveLength(0);

    const allTab = screen.getByRole('tab', { name: 'All Orders' });
    expect(allTab).toBeInTheDocument();
    fireEvent.click(allTab);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'all')).toHaveLength(1);
    expect(screen.getByText('Delivered Asha')).toBeInTheDocument();

    // Read-only rows: no action controls inside the All Orders section rows.
    const row = screen.getByTestId('all-orders-row');
    expect(within(row).queryAllByRole('button')).toHaveLength(0);
    expect(within(row).queryByRole('button', { name: /Cancel|Accept|Dispatch|Override/i })).not.toBeInTheDocument();

    // Search change fetches server-side.
    fireEvent.change(screen.getByTestId('all-orders-search-input'), {
      target: { value: 'Asha' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('Delivered Search Hit')).toBeInTheDocument();
    expect(ordersCalls((u) => u.searchParams.get('q') === 'Asha' && u.searchParams.get('view') === 'all')).toHaveLength(1);

    // Range change fetches with start/end.
    fireEvent.click(screen.getByTestId('mock-range-picker'));
    await flushPromises();
    await flushPromises();
    const rangeCalls = ordersCalls(
      (u) =>
        u.searchParams.get('view') === 'all' &&
        u.searchParams.get('start') === '2026-12-01' &&
        u.searchParams.get('end') === '2026-12-07',
    );
    expect(rangeCalls).toHaveLength(1);
    expect(screen.getByText('Delivered Asha')).toBeInTheDocument();

    // Load more appends the next page and carries the range/search.
    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));
    await flushPromises();
    await flushPromises();
    expect(screen.getByText('Delivered Page Two')).toBeInTheDocument();
    const loadMoreCalls = ordersCalls(
      (u) => u.searchParams.get('view') === 'all' && u.searchParams.get('page') === '2',
    );
    expect(loadMoreCalls).toHaveLength(1);
    expect(loadMoreCalls[0][0]).toContain('start=2026-12-01');
    expect(loadMoreCalls[0][0]).toContain('q=Asha');

    // Poll ticks while All Orders is open do not fetch All Orders again.
    const allFetchCount = ordersCalls((u) => u.searchParams.get('view') === 'all').length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(ordersCalls((u) => u.searchParams.get('view') === 'all')).toHaveLength(allFetchCount);

    // All Orders requests never carry the cancelled-view search param.
    expect(
      ordersCalls((u) => u.searchParams.get('view') === 'all' && u.searchParams.has('cancelled_q')),
    ).toHaveLength(0);

    // Switching back to Orders stops showing All Orders and keeps the live board.
    fireEvent.click(screen.getByRole('tab', { name: 'Orders' }));
    expect(screen.queryByTestId('all-orders-section')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Current Orders/i })).toBeInTheDocument();
  });

  it('All Orders shows error with Retry and recovers', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/admin/orders');
    let attempts = 0;

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      if (u.pathname === '/api/admin/orders' && u.searchParams.get('view') === 'all') {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve({ ok: false, status: 500, json: async () => ({ success: false }) });
        }
        return jsonOk(makeCompletedPage([makeCompletedOrder('d1111111-1111-4111-8111-111111111111')]));
      }
      return jsonOk(makeCancelledPage([]));
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'All Orders' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Failed to load all orders/i)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Delivered d111/i)).toBeInTheDocument();
    expect(attempts).toBe(2);
  });

  it('Rapido owner lifecycle: open panel without booking, book + Undo, rollback on failure, immediate Food Is Ready enables Dispatched, dispatch failure/success', async () => {
    vi.useRealTimers();
    window.history.replaceState(null, '', '/admin/orders');
    const ownerActions = await import('@/app/actions/ownerActions');
    const rapidoDrop = await import('@/app/actions/rapidoDropActions');
    vi.mocked(rapidoDrop.createRapidoDropUrl).mockResolvedValue({
      success: true,
      data: { url: 'https://app.example.com/drop/t1', expiresAt: new Date(Date.now() + 1_800_000).toISOString() },
    });
    vi.mocked(ownerActions.bookForRapido)
      .mockResolvedValueOnce({ success: false, error: 'Cannot book now' } as never)
      .mockResolvedValueOnce({
        success: true,
        data: { rapido_booked_at: '2026-12-25T10:00:00.000Z' },
      } as never);
    vi.mocked(ownerActions.unbookRapido).mockResolvedValue({ success: true } as never);
    vi.mocked(ownerActions.markFoodReady).mockResolvedValue({
      success: true,
      data: { order_status: 'ready', food_ready_at: '2026-12-25T10:02:00.000Z' },
    } as never);
    vi.mocked(ownerActions.dispatchOrder)
      .mockResolvedValueOnce({ success: false, error: 'Dispatch rejected' } as never)
      .mockResolvedValueOnce({ success: true, dispatchedVia: 'owner' } as never);

    mocks.fetchMock.mockImplementation((url: string) => {
      const u = new URL(String(url), 'http://localhost');
      if (u.pathname === '/api/admin/dashboard-snapshot') {
        return jsonOk(defaultSnapshot);
      }
      return jsonOk(null);
    });

    const initialOrder = toOrderRecord(
      makeOrderRow({
        id: '11111111-1111-4111-8111-111111111111',
        order_status: 'preparing',
        rider_id: null,
        rapido_booked_at: null,
      }),
    );

    render(
      <OwnerDashboardClient
        initialOrders={[initialOrder]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage([])}
      />,
    );
    await flushPromises();

    // 1. Open Rapido panel -> no booking mutation
    fireEvent.click(screen.getByRole('button', { name: /^Rapido$/i }));
    expect(await screen.findByTestId('rapido-drop-qr')).toBeInTheDocument();
    expect(ownerActions.bookForRapido).not.toHaveBeenCalled();
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-unassigned');

    // 2. Book failure rolls back to red and shows inline error
    fireEvent.click(screen.getByRole('button', { name: /^Booked$/i }));
    expect(await screen.findByTestId('rapido-control-error')).toHaveTextContent('Cannot book now');
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-unassigned');

    // 3. Book success -> green PREPARING · RAPIDO, Undo toast works
    fireEvent.click(screen.getByRole('button', { name: /^Booked$/i }));
    await flushPromises();
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-assigned');
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('PREPARING · RAPIDO');
    expect(screen.getByTestId('rapido-booked-badge')).toBeInTheDocument();
    const dispatchedBtn = screen.getByRole('button', { name: /^Dispatched$/i });
    expect(dispatchedBtn).toBeDisabled();

    // Trigger Undo from toast action
    const lastToastCall = mocks.toastPush.mock.calls.find(
      (call) => call[0] === 'Order booked for Rapido',
    );
    expect(lastToastCall?.[2]?.label).toBe('Undo');
    await act(async () => {
      lastToastCall?.[2]?.onClick();
      await Promise.resolve();
    });
    expect(ownerActions.unbookRapido).toHaveBeenCalledWith(initialOrder.id);
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-unassigned');

    // Re-book for Food Is Ready -> Dispatched flow
    vi.mocked(ownerActions.bookForRapido).mockResolvedValueOnce({
      success: true,
      data: { rapido_booked_at: '2026-12-25T10:01:00.000Z' },
    } as never);
    fireEvent.click(screen.getByRole('button', { name: /^Booked$/i }));
    await flushPromises();
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('PREPARING · RAPIDO');

    // 4. Food Is Ready immediately updates card to READY · RAPIDO and enables Dispatched
    fireEvent.click(screen.getByRole('button', { name: /^Food Is Ready$/i }));
    await flushPromises();
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('READY · RAPIDO');
    expect(screen.getByRole('button', { name: /^Dispatched$/i })).toBeEnabled();

    // 5. Dispatch failure keeps green ready card + inline dispatch error
    fireEvent.click(screen.getByRole('button', { name: /^Dispatched$/i }));
    await flushPromises();
    expect(screen.getByText(/Dispatch failed: Dispatch rejected/i)).toBeInTheDocument();
    expect(screen.getByTestId('order-status-pill')).toHaveTextContent('READY · RAPIDO');

    // 6. Dispatch success moves to blue OFD card, removes panel, shows Dispatch+Rapido chips, Rapido OFD strip, active Delivered, no Override
    fireEvent.click(screen.getByRole('button', { name: /^Dispatched$/i }));
    await flushPromises();
    expect(screen.getByTestId('order-card-header').className).toContain('bg-order-band-dispatched');
    expect(screen.getByTestId('order-card-header')).toHaveTextContent('Dispatch');
    expect(screen.getByTestId('order-card-header')).toHaveTextContent('Rapido');
    expect(screen.getByTestId('ofd-rider-status')).toHaveTextContent('Rapido • Out for Delivery');
    expect(screen.getByRole('button', { name: /^Delivered$/i })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Override$/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('rapido-panel')).not.toBeInTheDocument();
  });
});
