import { render, act, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { toOrderRecord, type OrderRow } from '@/types/orders';

const mocks = vi.hoisted(() => ({
  toastPush: vi.fn(),
  fetchMock: vi.fn(),
  searchParams: new URLSearchParams(),
  getMonthlyUsage: vi.fn(),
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
    button: ({ children, ...props }: React.HTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/printing/client', () => ({
  printReceipt: vi.fn(),
  canPrint: () => false,
  PRINT_SKIPPED: 'PRINT_SKIPPED_NO_ELECTRON',
}));

vi.mock('@/app/actions/usageActions', () => ({
  getMonthlyUsage: mocks.getMonthlyUsage,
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
}));

import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';

function makeOrder(overrides: Partial<OrderRow> = {}): OrderRow {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    friendly_id: 'G4B-0001',
    customer_name: 'Customer One',
    customer_phone: '9876543210',
    delivery_address: '10 Main St',
    order_status: 'preparing',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 320,
    items: [{ name: 'Paneer Roll', quantity: 1, price: 320 }],
    created_at: '2026-12-18T09:50:00.000Z',
    paid_at: '2026-12-18T09:50:05.000Z',
    updated_at: '2026-12-18T09:55:00.000Z',
    ...overrides,
  } as unknown as OrderRow;
}

const usageBase = {
  ordersUsed: 10,
  planId: 'starter',
  planName: 'Starter',
  priceINR: 999,
  includedOrders: 250,
  unlimited: false,
  overageOrders: 0,
  overageChargeINR: 0,
  priceLocked: false,
  planExpiry: '2027-03-31',
  licenseState: 'active',
  daysUntilExpiry: 19,
  istDay: 18,
  istDaysInMonth: 31,
};

function snapshotCalls() {
  return mocks.fetchMock.mock.calls.filter(([url]) =>
    String(url).startsWith('/api/admin/dashboard-snapshot'),
  );
}

function makeSnapshotResponse(overrides: Record<string, unknown> = {}) {
  return {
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
  };
}

describe('OwnerDashboardClient consolidated snapshot', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.searchParams = new URLSearchParams();
    mocks.fetchMock.mockReset();
    mocks.fetchMock.mockImplementation(() => Promise.resolve(makeSnapshotResponse()));
    vi.stubGlobal('fetch', mocks.fetchMock);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('makes one mount snapshot request including usage and skips standalone getMonthlyUsage', async () => {
    mocks.fetchMock.mockImplementation(() =>
      Promise.resolve(
        makeSnapshotResponse({
          usage: {
            ordersUsed: 15,
            planId: 'starter',
            planName: 'Starter',
            priceINR: 999,
            includedOrders: 250,
            unlimited: false,
            overageOrders: 0,
            overageChargeINR: 0,
            priceLocked: false,
            planExpiry: '2027-03-31',
            licenseState: 'active',
            daysUntilExpiry: 19,
            istDay: 18,
            istDaysInMonth: 31,
          },
        }),
      ),
    );

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(snapshotCalls()).toHaveLength(1);
    const mountUrl = new URL(snapshotCalls()[0][0] as string, 'http://localhost');
    expect(mountUrl.pathname).toBe('/api/admin/dashboard-snapshot');
    expect(mountUrl.searchParams.get('includeOrders')).toBe('0');
    expect(mountUrl.searchParams.get('includeUsage')).toBe('1');

    expect(mocks.getMonthlyUsage).not.toHaveBeenCalled();
    // More than 3 days left on an active plan: the advisory banner stays hidden.
    expect(screen.queryByTestId('plan-usage-banner')).not.toBeInTheDocument();
  });

  it('shows the plan usage banner when expiry is within 3 days', async () => {
    mocks.fetchMock.mockImplementation(() =>
      Promise.resolve(
        makeSnapshotResponse({
          usage: {
            ...usageBase,
            daysUntilExpiry: 3,
          },
        }),
      ),
    );

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('plan-usage-banner')).toBeInTheDocument();
    expect(screen.getByText('3 days left in your trial')).toBeInTheDocument();
  });

  it('shows the plan usage banner in grace even when more than 3 days remain', async () => {
    mocks.fetchMock.mockImplementation(() =>
      Promise.resolve(
        makeSnapshotResponse({
          usage: {
            ...usageBase,
            licenseState: 'grace',
            daysUntilExpiry: 10,
          },
        }),
      ),
    );

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('plan-usage-banner')).toBeInTheDocument();
  });

  it('hides the plan usage banner when expiry is null', async () => {
    mocks.fetchMock.mockImplementation(() =>
      Promise.resolve(
        makeSnapshotResponse({
          usage: {
            ...usageBase,
            licenseState: 'grace',
            daysUntilExpiry: null,
          },
        }),
      ),
    );

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByTestId('plan-usage-banner')).not.toBeInTheDocument();
  });

  it('polls one consolidated snapshot per 15s tick without usage and preserves hidden-tab skip', async () => {
    const initial = toOrderRecord(makeOrder());
    render(<OwnerDashboardClient initialOrders={[initial]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(snapshotCalls()).toHaveLength(1);

    // Tick 1 (visible): calls consolidated snapshot once with includeOrders=1 (default) and no includeUsage=1.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(snapshotCalls()).toHaveLength(2);
    const tickUrl = new URL(snapshotCalls()[1][0] as string, 'http://localhost');
    expect(tickUrl.searchParams.get('includeOrders')).toBeNull();
    expect(tickUrl.searchParams.get('includeUsage')).toBeNull();
    expect(tickUrl.searchParams.get('includeReturns')).toBe('0');
    expect(tickUrl.searchParams.get('since')).toBeNull();

    // Hidden tab: ticks do not fire.
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(snapshotCalls()).toHaveLength(2);

    // Visibility restore: fires one immediate consolidated snapshot.
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(snapshotCalls()).toHaveLength(3);
  });

  it('preserves existing orders when snapshot reports a failed orders section', async () => {
    const initial = toOrderRecord(makeOrder({ customer_name: 'Kept Customer' }));
    mocks.fetchMock.mockImplementation((url: string) => {
      if (String(url).includes('includeOrders=0')) {
        return Promise.resolve(makeSnapshotResponse());
      }
      return Promise.resolve(
        makeSnapshotResponse({
          orders: [],
          failed: { orders: 'Orders unavailable' },
        }),
      );
    });

    render(<OwnerDashboardClient initialOrders={[initial]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(screen.getByText('Kept Customer')).toBeInTheDocument();
  });

  it('retries includeUsage=1 on the next poll if the initial mount usage read failed', async () => {
    let callIdx = 0;
    mocks.fetchMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return Promise.resolve(
          makeSnapshotResponse({
            failed: { usage: 'Usage unavailable' },
          }),
        );
      }
      return Promise.resolve(
        makeSnapshotResponse({
          usage: {
            ordersUsed: 10,
            planId: 'starter',
            planName: 'Starter',
            priceINR: 999,
            includedOrders: 250,
            unlimited: false,
            overageOrders: 0,
            overageChargeINR: 0,
            priceLocked: false,
            planExpiry: '2027-03-31',
            licenseState: 'active',
            daysUntilExpiry: 2,
            istDay: 18,
            istDaysInMonth: 31,
          },
        }),
      );
    });

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('plan-usage-banner')).not.toBeInTheDocument();

    // Tick 1 retries includeUsage=1 because mount usage failed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    const tick1Url = new URL(snapshotCalls()[1][0] as string, 'http://localhost');
    expect(tick1Url.searchParams.get('includeUsage')).toBe('1');
    expect(screen.getByTestId('plan-usage-banner')).toBeInTheDocument();
    expect(screen.getByText('2 days left in your trial')).toBeInTheDocument();

    // Tick 2 omits includeUsage=1 once usage loaded successfully.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    const tick2Url = new URL(snapshotCalls()[2][0] as string, 'http://localhost');
    expect(tick2Url.searchParams.get('includeUsage')).toBeNull();
  });
});
