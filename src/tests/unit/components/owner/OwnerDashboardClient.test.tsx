import { render, act, screen, fireEvent } from '@testing-library/react';
import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getOwnerDashboardSnapshot, toggleOnlineStatus } from '@/app/actions/ownerActions';
import { subscribeDeliveryStatus } from '@/lib/deliveryStatus';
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

vi.mock('@/components/owner/RiderPayoutsPanel', () => ({
  default: () => <div>Rider Payouts (This Week)</div>,
}));

vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: vi.fn(),
  markFoodReady: vi.fn(),
  dispatchOrder: vi.fn(),
  markDeliveredByOwner: vi.fn(),
  toggleOnlineStatus: vi.fn(),
  getOwnerDashboardSnapshot: vi.fn(() => Promise.resolve({
    success: true,
    data: {
      orders: [],
      recommendations: [],
      lostBatchAlerts: [],
      pendingReturnIds: [],
      usage: null,
    },
  })),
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
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    vi.mocked(getOwnerDashboardSnapshot).mockResolvedValue({
      success: true,
      data: {
        orders: [],
        recommendations: [],
        lostBatchAlerts: [],
        pendingReturnIds: [],
        usage: null,
      },
    });
  });

  afterEach(() => {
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

  it('does not call the snapshot on ticks while document.hidden', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    // The mount-time bootstrap call happens once; hidden ticks must add none.
    await act(async () => {
      await Promise.resolve();
    });
    const callsAfterMount = vi.mocked(getOwnerDashboardSnapshot).mock.calls.length;
    expect(callsAfterMount).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });

    expect(vi.mocked(getOwnerDashboardSnapshot).mock.calls.length).toBe(callsAfterMount);
  });

  it('refreshes immediately when the tab becomes visible again', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });

    render(<OwnerDashboardClient initialOrders={[]} initialOnlineStatus={true} />);

    await act(async () => {
      await Promise.resolve();
    });
    vi.clearAllMocks();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(getOwnerDashboardSnapshot).toHaveBeenCalledTimes(1);
  });

  it('drops a pending row accepted elsewhere when the tab becomes visible', async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    vi.mocked(getOwnerDashboardSnapshot).mockResolvedValue({
      success: true,
      data: {
        orders: [{ ...staleOrderRow, order_status: 'preparing' }],
        recommendations: [],
        lostBatchAlerts: [],
        pendingReturnIds: [],
        usage: null,
      },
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
});
