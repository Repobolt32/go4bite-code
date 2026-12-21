import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CancelledOrdersPage } from '@/lib/cancelledOrdersRead';
import type { OrderRecord, OrderRow } from '@/types/orders';
import { toOrderRecord } from '@/types/orders';

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  fetchMock: vi.fn(),
  toastPush: vi.fn(),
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

vi.mock('@/app/actions/ownerActions', () => ({
  acceptOrder: vi.fn().mockResolvedValue({ success: true }),
  markFoodReady: vi.fn().mockResolvedValue({ success: true }),
  dispatchOrder: vi.fn().mockResolvedValue({ success: true }),
  markDeliveredByOwner: vi.fn().mockResolvedValue({ success: true }),
  ownerConfirmDelivery: vi.fn().mockResolvedValue({ success: true }),
  toggleOnlineStatus: vi.fn().mockResolvedValue({ success: true }),
  combineAndDispatch: vi.fn().mockResolvedValue({ success: true }),
  combineHeldPair: vi.fn().mockResolvedValue({ success: true }),
  bookForRapido: vi.fn().mockResolvedValue({ success: true }),
  unbookRapido: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/components/owner/PlanUsageBanner', () => ({
  default: () => null,
}));

import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';

function makeLiveOrder(overrides: Partial<OrderRow>): OrderRecord {
  return toOrderRecord({
    id: '00000000-0000-4000-8000-000000000001',
    friendly_id: 'G4B-001',
    customer_name: 'Live Customer',
    customer_phone: '9876543210',
    delivery_address: '10 Main St',
    order_status: 'confirmed',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 250,
    items: [{ id: 'i1', name: 'Dosa', quantity: 1, price: 250 }],
    created_at: '2026-12-21T10:00:00.000Z',
    updated_at: '2026-12-21T10:00:00.000Z',
    ...overrides,
  } as unknown as OrderRow);
}

function makeCancelledPage(overrides: Partial<CancelledOrdersPage> = {}): CancelledOrdersPage {
  return {
    orders: [
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        friendly_id: 'G4B-501',
        order_status: 'cancelled',
        created_at: '2026-12-21T09:00:00.000Z',
        updated_at: '2026-12-21T09:05:00.000Z',
        customer_name: 'Cancelled One',
        customer_phone: '9000000001',
        delivery_address: '21 Park Ave',
        items: [{ id: 'item-1', name: 'Idli', quantity: 2, price: 60 }],
        total_amount: 150,
        delivery_fee: 30,
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: 'pending',
        refunded_amount: null,
        cancelled_by: 'customer',
        cancel_reason: 'Took too long',
        customer_help_message: 'Please refund soon',
        cancellation_stage: 1,
        cancellation_refund_amount: 150,
        rider_id: null,
        rider_phone: null,
        riders: null,
      },
    ],
    linkedOrder: null,
    highlightedId: null,
    returns: {},
    query: '',
    page: 1,
    nextPage: null,
    ...overrides,
  };
}

describe('Orders page shell: stacked sections, Completed tab slot, and deep links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.searchParams = new URLSearchParams();
    mocks.fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          orders: [],
          recommendations: [],
          lostBatchAlerts: [],
          pendingReturnIds: [],
          usage: null,
        },
      }),
    });
    vi.stubGlobal('fetch', mocks.fetchMock);
    window.history.replaceState(null, '', '/admin/orders');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders Current Orders (confirmed + kitchen combined), Dispatched Orders, and Cancelled stacked with no tabs between them', () => {
    const confirmed = makeLiveOrder({
      id: '00000000-0000-4000-8000-000000000011',
      customer_name: 'Pending Pat',
      order_status: 'confirmed',
    });
    const kitchen = makeLiveOrder({
      id: '00000000-0000-4000-8000-000000000012',
      customer_name: 'Kitchen Kim',
      order_status: 'preparing',
    });
    const dispatched = makeLiveOrder({
      id: '00000000-0000-4000-8000-000000000013',
      customer_name: 'Dispatched Dan',
      order_status: 'out_for_delivery',
    });

    render(
      <OwnerDashboardClient
        initialOrders={[confirmed, kitchen, dispatched]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage()}
      />,
    );

    const currentHeading = screen.getByRole('heading', { name: /Current Orders \(2\)/i });
    const dispatchedHeading = screen.getByRole('heading', { name: /Dispatched Orders \(1\)/i });
    const cancelledHeading = screen.getByRole('heading', { name: /Cancelled \(1\)/i });

    expect(currentHeading).toBeInTheDocument();
    expect(dispatchedHeading).toBeInTheDocument();
    expect(cancelledHeading).toBeInTheDocument();

    // Stacked in order: Current Orders -> Dispatched Orders -> Cancelled
    expect(
      currentHeading.compareDocumentPosition(dispatchedHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      dispatchedHeading.compareDocumentPosition(cancelledHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(screen.getByText('Pending Pat')).toBeInTheDocument();
    expect(screen.getByText('Kitchen Kim')).toBeInTheDocument();
    expect(screen.getByText('Dispatched Dan')).toBeInTheDocument();
    expect(screen.getByText('Cancelled One')).toBeInTheDocument();

    // No extra /api/admin/orders fetch on initial mount (strict budget).
    expect(
      mocks.fetchMock.mock.calls.filter(
        ([u]) => new URL(String(u), 'http://localhost').pathname === '/api/admin/orders',
      ),
    ).toHaveLength(0);
  });

  it('switches to Completed tab slot at ?view=completed preserving ?q= and switches back cleanly', () => {
    mocks.searchParams = new URLSearchParams('q=Asha');
    window.history.replaceState(null, '', '/admin/orders?q=Asha');

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage({ query: 'Asha' })}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Completed' }));

    expect(window.location.search).toBe('?q=Asha&view=completed');
    expect(screen.getByTestId('completed-orders-placeholder')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Current Orders/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Orders' }));

    expect(window.location.search).toBe('?q=Asha');
    expect(screen.getByRole('heading', { name: /Current Orders/i })).toBeInTheDocument();
  });

  it('renders an out-of-page linkedOrder, highlights it, opens its details, and scrolls to it', () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    mocks.searchParams = new URLSearchParams('view=cancelled&order=G4B-005');
    const outOfPageOrder = {
      ...makeCancelledPage().orders[0],
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9',
      friendly_id: 'G4B-005',
      customer_name: 'Deep Link Target',
    };

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage({
          linkedOrder: outOfPageOrder,
          highlightedId: outOfPageOrder.id,
        })}
      />,
    );

    const cards = screen.getAllByTestId('cancelled-order-card');
    expect(cards).toHaveLength(2);
    const highlighted = cards.find(
      (el) => el.getAttribute('data-order-id') === outOfPageOrder.id,
    );
    expect(highlighted).toBeDefined();
    expect(highlighted).toHaveAttribute('data-highlighted', 'true');
    const detailsEl = highlighted!.querySelector('details');
    expect(detailsEl).toHaveAttribute('open');
    expect(scrollIntoViewMock).toHaveBeenCalled();
  });

  it('scrolls to #cancelled-orders-section when ?view=cancelled has no highlighted order', () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    mocks.searchParams = new URLSearchParams('view=cancelled');

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage()}
      />,
    );

    expect(document.getElementById('cancelled-orders-section')).toBeInTheDocument();
    expect(scrollIntoViewMock).toHaveBeenCalled();
  });

  it('loads the next page of cancelled orders when Load more is clicked', async () => {
    const page2Order = {
      ...makeCancelledPage().orders[0],
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      friendly_id: 'G4B-502',
      customer_name: 'Page Two User',
    };

    mocks.fetchMock.mockImplementation((url: string) => {
      if (String(url).startsWith('/api/admin/orders?view=cancelled')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: makeCancelledPage({
              orders: [page2Order],
              page: 2,
              nextPage: null,
            }),
          }),
        });
      }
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
          },
        }),
      });
    });

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage({ nextPage: 2 })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));

    await waitFor(() => expect(screen.getByText('Page Two User')).toBeInTheDocument());
  });

  it('uses responsive 3-column grids without opacity-70 on Dispatched Orders and styles OnlineToggle ON with online-active token', () => {
    const current = makeLiveOrder({
      id: '00000000-0000-4000-8000-000000000021',
      customer_name: 'Current Grid',
      order_status: 'preparing',
    });
    const dispatched = makeLiveOrder({
      id: '00000000-0000-4000-8000-000000000022',
      customer_name: 'Dispatched Grid',
      order_status: 'out_for_delivery',
    });

    render(
      <OwnerDashboardClient
        initialOrders={[current, dispatched]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage()}
      />,
    );

    const currentSection = document.getElementById('current-orders-section') as HTMLElement;
    const currentGrid = currentSection.querySelector('.grid') as HTMLElement;
    expect(currentGrid).toBeInTheDocument();
    expect(currentGrid.className).toContain('grid-cols-1');
    expect(currentGrid.className).toContain('md:grid-cols-2');
    expect(currentGrid.className).toContain('xl:grid-cols-3');

    const dispatchedSection = document.getElementById('dispatched-orders-section') as HTMLElement;
    const dispatchedGrid = dispatchedSection.querySelector('.grid') as HTMLElement;
    expect(dispatchedGrid).toBeInTheDocument();
    expect(dispatchedGrid.className).toContain('grid-cols-1');
    expect(dispatchedGrid.className).toContain('md:grid-cols-2');
    expect(dispatchedGrid.className).toContain('xl:grid-cols-3');
    expect(dispatchedGrid.className).not.toContain('opacity-70');

    const toggle = screen.getByTestId('online-toggle');
    expect(toggle.className).toContain('bg-online-active');
  });
});
