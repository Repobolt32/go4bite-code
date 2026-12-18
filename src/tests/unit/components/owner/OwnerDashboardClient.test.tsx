import { render, act, screen, fireEvent } from '@testing-library/react';
import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getBatchRecommendations, getLostBatchAlerts, getOrdersForOwner, toggleOnlineStatus } from '@/app/actions/ownerActions';
import { subscribeDeliveryStatus } from '@/lib/deliveryStatus';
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

describe('OwnerDashboardClient poll gate (F1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.searchParams = new URLSearchParams();
    mocks.fetchMock.mockReset();
    mocks.fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: [] }),
    });
    vi.stubGlobal('fetch', mocks.fetchMock);
    vi.mocked(getOrdersForOwner).mockResolvedValue({ success: true, data: [] });
    vi.mocked(getBatchRecommendations).mockResolvedValue({ success: true, data: [] });
    vi.mocked(getLostBatchAlerts).mockResolvedValue({ success: true, data: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('does not mount the rider payouts panel on the orders dashboard', () => {
    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    expect(screen.queryByText('Rider Payouts (This Week)')).not.toBeInTheDocument();
  });

  it('links the payouts shortcut to the settlements page', () => {
    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    expect(screen.getByRole('link', { name: 'View Rider Payouts' })).toHaveAttribute(
      'href',
      '/admin/settlements',
    );
  });

  it('does not call billable refreshers on ticks while document.hidden', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    // Mount-time calls already happened (ungated by design); ticks must add none.
    const recBefore = vi.mocked(getBatchRecommendations).mock.calls.length;
    const alertsBefore = vi.mocked(getLostBatchAlerts).mock.calls.length;

    await act(async () => { vi.advanceTimersByTime(15000); });
    await act(async () => { vi.advanceTimersByTime(15000); });

    expect(vi.mocked(getBatchRecommendations).mock.calls.length).toBe(recBefore);
    expect(vi.mocked(getLostBatchAlerts).mock.calls.length).toBe(alertsBefore);
    expect(mocks.fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes immediately when the tab becomes visible again', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    // Mount-time calls are expected; only the resume path is under test here.
    vi.clearAllMocks();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(getBatchRecommendations).toHaveBeenCalled();
    expect(getLostBatchAlerts).toHaveBeenCalled();
  });

  it('drops a pending row accepted elsewhere when the tab becomes visible', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: [{ ...staleOrderRow, order_status: 'preparing' }],
      }),
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );

    expect(screen.getByRole('button', { name: /accept/i })).toBeInTheDocument();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(mocks.fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/admin\/orders/),
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    );
    expect(getOrdersForOwner).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();
  });

  it('broadcasts the dashboard online toggle so the layout bell silences immediately', async () => {
    vi.mocked(toggleOnlineStatus).mockResolvedValue({
      success: true,
    } as unknown as Awaited<ReturnType<typeof toggleOnlineStatus>>);
    const seen: boolean[] = [];
    const unsubscribe = subscribeDeliveryStatus((enabled) => seen.push(enabled));

    try {
      render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('online-toggle'));
        await Promise.resolve();
      });

      expect(toggleOnlineStatus).toHaveBeenCalledWith(false);
      expect(seen).toEqual([false]);
    } finally {
      unsubscribe();
    }
  });

  it('enforces single-flight so overlapping ticks and visibility refreshes do not stack fetch calls', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    let resolvePending!: (value: unknown) => void;
    mocks.fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    // First poll tick starts an in-flight /api/admin/orders request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);

    // Overlapping visibilitychange while still in-flight must not start a second request.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);

    // Resolving the in-flight request frees the single-flight guard for the next tick.
    await act(async () => {
      resolvePending({ ok: true, json: async () => ({ success: true, data: [] }) });
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts a hanging orders fetch after 10s, keeps current orders, and shows no error toast', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    let capturedSignal: AbortSignal | undefined;
    mocks.fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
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
    mocks.fetchMock
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: [] }) });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );

    // t=15s: Poll 1 fails (streak=1, backoff=30s -> next eligible at t=45s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Stale Customer')).toBeInTheDocument();
    expect(mocks.toastPush).not.toHaveBeenCalled();

    // t=30s: skipped during 30s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);

    // t=45s: Poll 2 retries and fails (streak=2, backoff=60s -> next eligible at t=105s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(2);

    // t=60s, 75s, 90s: skipped during 60s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(2);

    // t=105s: Poll 3 retries and fails (streak=3, backoff=120s -> next eligible at t=225s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(3);

    // t=120s..210s: skipped during 120s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(3);

    // t=225s: Poll 4 retries and fails (streak=4, capped at 120s -> next eligible at t=345s, not 240s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(4);

    // t=240s..330s: skipped during capped 120s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(4);

    // t=345s: Poll 5 succeeds and resets backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(5);

    // t=360s: Poll 6 resumes healthy 15s cadence immediately.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(6);
    expect(mocks.toastPush).not.toHaveBeenCalled();
  });

  it('allows visibilitychange to trigger recovery during backoff and resets cadence on success', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.fetchMock
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [{ ...staleOrderRow, order_status: 'preparing' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [{ ...staleOrderRow, order_status: 'preparing' }],
        }),
      });

    render(
      <OwnerDashboardClient
        initialOrders={[toOrderRecord(staleOrderRow)]}
        initialOnlineStatus={true}
      />,
    );

    // Poll 1 fails -> enters 30s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);

    // Visibility recovery bypasses backoff immediately when not in flight and succeeds.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();

    // Next 15s tick runs normally because recovery reset the backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('forwards the active ?q= search parameter to GET /api/admin/orders on refresh', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    mocks.searchParams = new URLSearchParams('q=Riya+9876');

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });

    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = new URL(mocks.fetchMock.mock.calls[0][0] as string, 'http://localhost');
    expect(calledUrl.pathname).toBe('/api/admin/orders');
    expect(calledUrl.searchParams.get('q')).toBe('Riya 9876');
  });
});
