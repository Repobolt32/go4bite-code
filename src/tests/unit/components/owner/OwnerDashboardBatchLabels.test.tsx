import { render, act, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { toOrderRecord, type OrderRow } from '@/types/orders';

const mocks = vi.hoisted(() => ({
  fetchMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ push: vi.fn() }),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
    button: ({ children, ...props }: React.HTMLAttributes<HTMLButtonElement>) => (
      <button {...props}>{children}</button>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/printing/client', () => ({
  printReceipt: vi.fn(),
  canPrint: () => false,
  PRINT_SKIPPED: 'PRINT_SKIPPED_NO_ELECTRON',
}));

vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: vi.fn(),
  markFoodReady: vi.fn(),
  dispatchOrder: vi.fn(),
  markDeliveredByOwner: vi.fn(),
  ownerConfirmDelivery: vi.fn(),
  bookForRapido: vi.fn(),
  unbookRapido: vi.fn(),
}));

vi.mock('@/app/actions/ownerOrderCancelActions', () => ({
  cancelOrderByOwner: vi.fn(),
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
}));

vi.mock('@/components/owner/PlanUsageBanner', () => ({
  default: () => null,
}));

vi.mock('@/components/admin/ReportRangePicker', () => ({
  default: () => null,
}));

import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';

const BATCH_ID = '99999999-2222-4333-8444-555555555555';

function makeCombinedOrder(id: string, batchIndex: number, customerName: string): OrderRow {
  return {
    id,
    friendly_id: `#GR-${batchIndex}`,
    customer_name: customerName,
    customer_phone: '9876543210',
    delivery_address: '123 Test St',
    order_status: 'ready',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 300,
    items: [{ name: 'Test Item', quantity: 1, price: 300 }],
    created_at: '2026-12-21T10:00:00.000Z',
    updated_at: '2026-12-21T10:00:00.000Z',
    batch_id: BATCH_ID,
    batch_index: batchIndex,
    rider_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    rider_phone: '9999999999',
    lat: 24.8,
    lng: 85.02,
    distance_km: 2,
  } as unknown as OrderRow;
}

describe('Owner dashboard combined order labels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: { orders: [], pendingReturnIds: [], usage: null },
      }),
    });
    vi.stubGlobal('fetch', mocks.fetchMock);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('labels each combined parcel with its own stop index and exposes no manual batch controls', async () => {
    const stop1 = toOrderRecord(makeCombinedOrder('11111111-2222-4333-8444-555555555551', 1, 'Stop One'));
    const stop2 = toOrderRecord(makeCombinedOrder('11111111-2222-4333-8444-555555555552', 2, 'Stop Two'));

    render(<OwnerDashboardClient initialOrders={[stop1, stop2]} initialOnlineStatus={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText('Combined · Stop 1 of 2 — tap Dispatch')).toBeInTheDocument();
    expect(screen.getByText('Combined · Stop 2 of 2 — tap Dispatch')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Merge into 1 trip/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Combine with/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/RECOMMEND/i)).not.toBeInTheDocument();
  });
});
