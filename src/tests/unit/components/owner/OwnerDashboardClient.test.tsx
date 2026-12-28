import { render, act, screen, fireEvent } from '@testing-library/react';
import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  dispatchOrder,
  getBatchRecommendations,
  getLostBatchAlerts,
  getOrdersForOwner,
  getPendingReturnOrderIds,
} from '@/app/actions/ownerActions';
import { toOrderRecord } from '@/types/orders';
import type { OrderRow } from '@/types/orders';

const mocks = vi.hoisted(() => ({
  toastPush: vi.fn(),
  fetchMock: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ push: mocks.toastPush }),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/owner/RiderPayoutsPanel', () => ({
  default: () => <div>Rider Payouts (This Week)</div>,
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
  getPendingReturnOrderIds: vi.fn(() => Promise.resolve({ success: true, data: [] })),
  combineAndDispatch: vi.fn(),
  combineHeldPair: vi.fn(),
  bookForRapido: vi.fn(),
  unbookRapido: vi.fn(),
  getRiderInfoById: vi.fn(() => Promise.resolve(null)),
  getWeeklyRiderPayouts: vi.fn(() => Promise.resolve({ success: true, data: [] })),
}));

const staleOrderRow = {
  id: '00000000-0000-0000-0000-000000000001',
  friendly_id: '#1001',
  customer_name: 'Stale Customer',
  customer_phone: '9876543210',
  delivery_address: '123 Test St',
  order_status: 'confirmed',
  payment_status: 'pending',
  payment_method: 'cod',
  total_amount: 500,
  items: [{ name: 'Test Item', quantity: 1, price: 500 }],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
} as unknown as OrderRow;

function isSnapshotUrl(url: string) {
  return url === '/api/admin/dashboard-snapshot' || url.startsWith('/api/admin/dashboard-snapshot?');
}

function isOrdersTickSnapshot(url: string) {
  return isSnapshotUrl(url) && !url.includes('includeOrders=0');
}

function callsFor(prefix: string) {
  if (prefix === '/api/admin/dashboard-snapshot:orders') {
    return mocks.fetchMock.mock.calls.filter(([url]) => isOrdersTickSnapshot(String(url)));
  }
  return mocks.fetchMock.mock.calls.filter(([url]) => String(url).startsWith(prefix));
}

function emptyOk(overrides: Record<string, unknown> = {}) {
  return Promise.resolve({
    ok: true,
    json: async () => ({
      success: true,
      data: {
        orders: [],
        recommendations: [],
        lostBatchAlerts: [],
        pendingReturnIds: [],
        usage: null,
        ...overrides,
      },
    }),
  });
}

describe('OwnerDashboardClient poll gate (F1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.searchParams = new URLSearchParams();
    mocks.fetchMock.mockReset();
    mocks.fetchMock.mockImplementation(() => emptyOk());
    vi.stubGlobal('fetch', mocks.fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('does not mount the rider payouts panel on the orders dashboard', () => {
    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    expect(screen.queryByText('Rider Payouts (This Week)')).not.toBeInTheDocument();
  });

  it('does not render a View Rider Payouts link on the orders dashboard', () => {
    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    expect(screen.queryByRole('link', { name: 'View Rider Payouts' })).not.toBeInTheDocument();
  });

  it('does not call billable refreshers on ticks while document.hidden', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Mount-time advisory fetches happened; ticks while hidden must add none.
    const callsAfterMount = mocks.fetchMock.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });

    expect(mocks.fetchMock.mock.calls.length).toBe(callsAfterMount);
    expect(getBatchRecommendations).not.toHaveBeenCalled();
    expect(getLostBatchAlerts).not.toHaveBeenCalled();
    expect(getPendingReturnOrderIds).not.toHaveBeenCalled();
    expect(getOrdersForOwner).not.toHaveBeenCalled();
  });

  it('refreshes orders and all advisories via GET endpoints when the tab becomes visible again', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    mocks.fetchMock.mockClear();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(callsFor('/api/admin/dashboard-snapshot').length).toBe(1);
    expect(getBatchRecommendations).not.toHaveBeenCalled();
    expect(getLostBatchAlerts).not.toHaveBeenCalled();
    expect(getPendingReturnOrderIds).not.toHaveBeenCalled();
  });

  it('drops a pending row accepted elsewhere when the tab becomes visible', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.fetchMock.mockImplementation((url: string) => {
      if (isOrdersTickSnapshot(url)) {
        return emptyOk({ orders: [{ ...staleOrderRow, order_status: 'preparing' }] });
      }
      return emptyOk();
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole('button', { name: /accept/i })).toBeInTheDocument();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(callsFor('/api/admin/dashboard-snapshot:orders')[0]).toEqual([
      expect.stringMatching(/^\/api\/admin\/dashboard-snapshot/),
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    ]);
    expect(getOrdersForOwner).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();
  });

  it('renders no duplicate online toggle in the dashboard page', () => {
    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    expect(screen.queryByTestId('online-toggle')).not.toBeInTheDocument();
  });

  it('enforces single-flight so overlapping ticks and visibility refreshes do not stack fetch calls', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    let resolvePending!: (value: unknown) => void;
    let ordersCalls = 0;
    mocks.fetchMock.mockImplementation((url: string) => {
      if (isOrdersTickSnapshot(url)) {
        ordersCalls += 1;
        if (ordersCalls === 1) {
          return new Promise((resolve) => {
            resolvePending = resolve;
          });
        }
      }
      return emptyOk();
    });

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    // First poll tick starts an in-flight /api/admin/dashboard-snapshot request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);

    // Overlapping visibilitychange while still in-flight must not start a second request.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);

    // Resolving the in-flight request frees the single-flight guard for the next tick.
    await act(async () => {
      resolvePending(await emptyOk());
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(2);
  });

  it('aborts a hanging snapshot fetch after 10s, keeps current orders, and shows no error toast', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    let capturedSignal: AbortSignal | undefined;
    mocks.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (isOrdersTickSnapshot(url)) {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      return emptyOk();
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9999);
    });
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.getByText('Stale Customer')).toBeInTheDocument();
    expect(mocks.toastPush).not.toHaveBeenCalled();
  });

  it('applies bounded exponential backoff on failures and resets to 15s cadence on success', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    const orderResponses: Array<() => Promise<unknown>> = [
      () => Promise.resolve({ ok: false, status: 500 }),
      () => Promise.reject(new Error('network down')),
      () => Promise.resolve({ ok: false, status: 503 }),
      () => Promise.resolve({ ok: false, status: 500 }),
      () => emptyOk(),
      () => emptyOk(),
    ];
    mocks.fetchMock.mockImplementation((url: string) => {
      if (isOrdersTickSnapshot(url)) {
        const next = orderResponses.shift();
        return next ? next() : emptyOk();
      }
      return emptyOk();
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // t=15s: Poll 1 fails (streak=1, backoff=30s -> next eligible at t=45s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);
    expect(screen.getByText('Stale Customer')).toBeInTheDocument();
    expect(mocks.toastPush).not.toHaveBeenCalled();

    // t=30s: skipped during 30s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);

    // t=45s: Poll 2 retries and fails (streak=2, backoff=60s -> next eligible at t=105s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(2);

    // t=60s, 75s, 90s: skipped during 60s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(2);

    // t=105s: Poll 3 retries and fails (streak=3, backoff=120s -> next eligible at t=225s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(3);

    // t=120s..210s: skipped during 120s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(3);

    // t=225s: Poll 4 retries and fails (streak=4, capped at 120s -> next eligible at t=345s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(4);

    // t=240s..330s: skipped during capped 120s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(4);

    // t=345s: Poll 5 succeeds and resets backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(5);

    // t=360s: Poll 6 resumes healthy 15s cadence immediately.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(6);
    expect(mocks.toastPush).not.toHaveBeenCalled();
  });

  it('allows visibilitychange to trigger recovery during backoff and resets cadence on success', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    const orderResponses: Array<() => Promise<unknown>> = [
      () => Promise.resolve({ ok: false, status: 500 }),
      () => emptyOk({ orders: [{ ...staleOrderRow, order_status: 'preparing' }] }),
      () => emptyOk({ orders: [{ ...staleOrderRow, order_status: 'preparing' }] }),
    ];
    mocks.fetchMock.mockImplementation((url: string) => {
      if (isOrdersTickSnapshot(url)) {
        const next = orderResponses.shift();
        return next ? next() : emptyOk();
      }
      return emptyOk();
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Poll 1 fails -> enters 30s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);

    // Visibility recovery bypasses backoff immediately when not in flight and succeeds.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();

    // Next 15s tick runs normally because recovery reset the backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(3);
  });

  it('forwards the active ?q= search parameter to GET /api/admin/dashboard-snapshot on refresh', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.searchParams = new URLSearchParams('q=Riya+9876');

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });

    const orderCalls = callsFor('/api/admin/dashboard-snapshot:orders');
    expect(orderCalls).toHaveLength(1);
    const calledUrl = new URL(orderCalls[0][0] as string, 'http://localhost');
    expect(calledUrl.pathname).toBe('/api/admin/dashboard-snapshot');
    expect(calledUrl.searchParams.get('q')).toBe('Riya 9876');
  });

  it('applies healthy snapshot sections even when another section reports a server failure', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.fetchMock.mockImplementation((url: string) => {
      if (isSnapshotUrl(url)) {
        return emptyOk({
          pendingReturnIds: [staleOrderRow.id],
          failed: { recommendations: 'Recommendations unavailable' },
        });
      }
      return emptyOk();
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(callsFor('/api/admin/dashboard-snapshot')).toHaveLength(1);
    expect(screen.queryByText(/Food Returns/i)).not.toBeInTheDocument();
    expect(screen.getByText('Stale Customer')).toBeInTheDocument();
  });

  it('discards a stale in-flight orders refresh that resolves after a completed dispatch mutation', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    const readyRow = {
      ...staleOrderRow,
      order_status: 'ready',
      updated_at: '2026-12-18T00:00:00.000Z',
    } as unknown as OrderRow;

    let resolveStaleOrders!: (value: unknown) => void;
    let ordersCalls = 0;
    mocks.fetchMock.mockImplementation((url: string) => {
      if (isOrdersTickSnapshot(url)) {
        ordersCalls += 1;
        if (ordersCalls === 1) {
          return new Promise((resolve) => {
            resolveStaleOrders = resolve;
          });
        }
      }
      return emptyOk();
    });
    vi.mocked(dispatchOrder).mockResolvedValueOnce({
      success: true,
      dispatchedVia: 'owner',
    } as never);

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(readyRow)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Start an in-flight GET /api/admin/dashboard-snapshot poll while the order is still ready.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(callsFor('/api/admin/dashboard-snapshot:orders')).toHaveLength(1);

    // Complete Manual dispatch before the in-flight GET resolves.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Dispatch$/i }));
      await Promise.resolve();
    });
    expect(screen.getByText('Dispatch')).toBeInTheDocument();

    // Even if the stale in-flight GET later resolves with the pre-dispatch 'ready' row,
    // it must not revert the card back to 'ready' / show Manual dispatch again.
    await act(async () => {
      resolveStaleOrders(await emptyOk({ orders: [readyRow] }));
      await Promise.resolve();
    });

    expect(screen.getByText('Dispatch')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Dispatch$/i })).not.toBeInTheDocument();
  });

  it('optimistically dispatches only the selected batched parcel and leaves its sibling ready', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    const parcelA = {
      ...staleOrderRow,
      id: '00000000-0000-0000-0000-000000000011',
      friendly_id: '#2001',
      customer_name: 'Batch Parcel A',
      order_status: 'ready',
      batch_id: 'batch-owner-1',
      batch_index: 1,
      manual_dispatch: false,
      pickup_otp_verified_at: null,
      rider_started_at: null,
    } as unknown as OrderRow;
    const parcelB = {
      ...staleOrderRow,
      id: '00000000-0000-0000-0000-000000000012',
      friendly_id: '#2002',
      customer_name: 'Batch Parcel B',
      order_status: 'ready',
      batch_id: 'batch-owner-1',
      batch_index: 2,
      manual_dispatch: false,
      pickup_otp_verified_at: null,
      rider_started_at: null,
    } as unknown as OrderRow;
    vi.mocked(dispatchOrder).mockResolvedValueOnce({
      success: true,
      dispatchedVia: 'rider',
    } as never);

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(parcelA), toOrderRecord(parcelB)]}
        initialOnlineStatus={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const dispatchButtons = screen.getAllByRole('button', { name: /^Dispatch$/i });
    expect(dispatchButtons).toHaveLength(2);
    await act(async () => {
      fireEvent.click(dispatchButtons[0]);
      await Promise.resolve();
    });

    expect(vi.mocked(dispatchOrder)).toHaveBeenCalledWith(parcelA.id);
    const remainingDispatch = screen.getAllByRole('button', { name: /^Dispatch$/i });
    expect(remainingDispatch).toHaveLength(1);
    expect(screen.getByText('Batch Parcel B')).toBeInTheDocument();
  });

});
