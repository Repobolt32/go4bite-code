import { StrictMode } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CancelledOrdersPage } from '@/lib/cancelledOrdersRead';
import type { CompletedOrdersPage } from '@/lib/completedOrdersRead';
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

vi.mock('@/app/actions/ownerOrderCancelActions', () => ({
  cancelOrderByOwner: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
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

function makeCompletedPage(overrides: Partial<CompletedOrdersPage> = {}): CompletedOrdersPage {
  return {
    orders: [
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        friendly_id: 'ORD-701',
        order_status: 'delivered',
        created_at: '2026-12-21T08:00:00.000Z',
        delivered_at: '2026-12-21T08:35:00.000Z',
        auto_completed_at: null,
        customer_name: 'Delivered Asha',
        customer_phone: '9876543210',
        delivery_address: '10 Main St',
        items: [{ id: 'item-1', name: 'Dosa', quantity: 1, price: 120 }],
        total_amount: 120,
        payment_method: 'online',
        payment_status: 'paid',
        rider_id: '22222222-2222-4222-8222-222222222222',
        rider_phone: '9111111111',
        manual_dispatch: false,
        delivery_override_at: null,
        riders: { name: 'Ravi', phone: '9111111111' },
      },
    ],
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

  it('renders only Current Orders on the Orders tab, and Cancelled on its own tab, with no Dispatched Orders section', () => {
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

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent?.trim())).toEqual([
      'Orders',
      'Cancelled',
      'All Orders',
    ]);
    expect(screen.getByRole('tab', { name: 'Orders' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Cancelled' })).toHaveAttribute('aria-selected', 'false');

    const currentSection = document.getElementById('current-orders-section') as HTMLElement;
    expect(currentSection).toBeInTheDocument();
    expect(currentSection.contains(screen.getByText('Pending Pat'))).toBe(true);
    expect(currentSection.contains(screen.getByText('Kitchen Kim'))).toBe(true);
    expect(currentSection.contains(screen.getByText('Dispatched Dan'))).toBe(true);
    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Cancelled \(/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Cancelled One/)).not.toBeInTheDocument();
    expect(document.getElementById('cancelled-orders-section')).toBeNull();
    expect(screen.queryByRole('heading', { name: /Dispatched Orders/i })).not.toBeInTheDocument();
    expect(document.getElementById('dispatched-orders-section')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Cancelled' }));

    expect(window.location.search).toBe('?view=cancelled');
    expect(screen.getByRole('tab', { name: 'Cancelled' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('heading', { name: 'Current Orders' })).not.toBeInTheDocument();
    expect(document.getElementById('current-orders-section')).toBeNull();
    expect(
      document.getElementById('cancelled-orders-section')?.contains(screen.getByText(/Cancelled One/)),
    ).toBe(true);
    expect(screen.getByRole('heading', { name: /Cancelled \(1\)/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Orders' }));

    expect(window.location.search).toBe('');
    expect(screen.getByRole('heading', { name: 'Current Orders' })).toBeInTheDocument();
    expect(screen.queryByText(/Cancelled One/)).not.toBeInTheDocument();

    // No extra /api/admin/orders fetch on initial mount or tab switches with SSR data.
    expect(
      mocks.fetchMock.mock.calls.filter(
        ([u]) => new URL(String(u), 'http://localhost').pathname === '/api/admin/orders',
      ),
    ).toHaveLength(0);
  });

  it('switches to All Orders at ?view=all preserving ?q=, fetches once without SSR data, and switches back cleanly', async () => {
    mocks.searchParams = new URLSearchParams('q=Asha');
    window.history.replaceState(null, '', '/admin/orders?q=Asha');

    mocks.fetchMock.mockImplementation((url: string) => {
      if (String(url).startsWith('/api/admin/orders?view=all')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: makeCompletedPage({ query: 'Asha' }),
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
        initialCancelledData={makeCancelledPage({ query: 'Asha' })}
      />,
    );

    // No /api/admin/orders call on initial Orders mount
    expect(
      mocks.fetchMock.mock.calls.filter(
        ([u]) => new URL(String(u), 'http://localhost').pathname === '/api/admin/orders',
      ),
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole('tab', { name: 'All Orders' }));

    expect(window.location.search).toBe('?q=Asha&view=all');
    expect(screen.getByTestId('all-orders-section')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Current Orders/i })).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByText('Delivered Asha')).toBeInTheDocument());
    expect(
      mocks.fetchMock.mock.calls.filter(([u]) =>
        String(u).startsWith('/api/admin/orders?view=all&q=Asha'),
      ),
    ).toHaveLength(1);

    fireEvent.click(screen.getByRole('tab', { name: 'Orders' }));

    expect(window.location.search).toBe('?q=Asha');
    expect(screen.getByRole('heading', { name: /Current Orders/i })).toBeInTheDocument();
  });

  it('lazily fetches All Orders on ?view=all (never SSR) and renders Auto-completed badge', async () => {
    mocks.searchParams = new URLSearchParams('view=all');
    window.history.replaceState(null, '', '/admin/orders?view=all');

    const autoCompletedOrder = {
      ...makeCompletedPage().orders[0],
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9',
      friendly_id: 'ORD-999',
      customer_name: 'Auto Delivered User',
      auto_completed_at: '2026-12-21T09:10:00.000Z',
    };

    mocks.fetchMock.mockImplementation((url: string) => {
      if (String(url).startsWith('/api/admin/orders?view=all')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: makeCompletedPage({ orders: [autoCompletedOrder] }),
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
        initialCancelledData={makeCancelledPage()}
      />,
    );

    await waitFor(() => expect(screen.getByText('Auto Delivered User')).toBeInTheDocument());
    expect(screen.getByText('Auto-completed')).toBeInTheDocument();
    expect(
      mocks.fetchMock.mock.calls.filter(
        ([u]) => new URL(String(u), 'http://localhost').pathname === '/api/admin/orders',
      ),
    ).toHaveLength(1);
  });

  it('shows Retry when switching to All Orders fails and loads rows on retry + supports Load more', async () => {
    let attempt = 0;
    const page2Order = {
      ...makeCompletedPage().orders[0],
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      friendly_id: 'ORD-702',
      customer_name: 'Completed Page Two',
    };

    mocks.fetchMock.mockImplementation((url: string) => {
      const urlStr = String(url);
      if (urlStr.startsWith('/api/admin/orders?view=all')) {
        attempt += 1;
        if (attempt === 1) {
          return Promise.resolve({ ok: false, status: 500, json: async () => ({ success: false }) });
        }
        if (urlStr.includes('page=2')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: makeCompletedPage({ orders: [page2Order], page: 2, nextPage: null }),
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: makeCompletedPage({ nextPage: 2 }),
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
        initialCancelledData={makeCancelledPage()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'All Orders' }));

    await waitFor(() =>
      expect(screen.getByText(/Failed to load all orders/i)).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));

    await waitFor(() => expect(screen.getByText('Delivered Asha')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));

    await waitFor(() => expect(screen.getByText('Completed Page Two')).toBeInTheDocument());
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
    const detailsButton = highlighted!.querySelector('button[aria-expanded]');
    expect(detailsButton).toHaveAttribute('aria-expanded', 'true');
    expect(scrollIntoViewMock).toHaveBeenCalled();
  });

  it('shows only the Cancelled section with the Cancelled tab selected on ?view=cancelled', () => {
    mocks.searchParams = new URLSearchParams('view=cancelled');
    window.history.replaceState(null, '', '/admin/orders?view=cancelled');

    render(
      <OwnerDashboardClient
        initialOrders={[]}
        initialOnlineStatus={true}
        initialCancelledData={makeCancelledPage()}
      />,
    );

    expect(document.getElementById('cancelled-orders-section')).toBeInTheDocument();
    expect(document.getElementById('current-orders-section')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Cancelled' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: /Cancelled \(1\)/i })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Current Orders' })).not.toBeInTheDocument();
  });

  it('loads the next page of cancelled orders when Load more is clicked', async () => {
    mocks.searchParams = new URLSearchParams('view=cancelled');
    window.history.replaceState(null, '', '/admin/orders?view=cancelled');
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

    await waitFor(() => expect(screen.getByText(/Page Two User/)).toBeInTheDocument());
  });

  it('does not fetch legacy orders reads on initial mount under StrictMode', async () => {
    render(
      <StrictMode>
        <OwnerDashboardClient
          initialOrders={[]}
          initialOnlineStatus={true}
          initialCancelledData={makeCancelledPage()}
        />
      </StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      mocks.fetchMock.mock.calls.filter(
        ([u]) => new URL(String(u), 'http://localhost').pathname === '/api/admin/orders',
      ),
    ).toHaveLength(0);
  });

  it('uses one responsive 3-column grid for all active statuses and removes the duplicate OnlineToggle', () => {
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
    expect(currentSection.contains(screen.getByText('Current Grid'))).toBe(true);
    expect(currentSection.contains(screen.getByText('Dispatched Grid'))).toBe(true);

    expect(document.getElementById('dispatched-orders-section')).toBeNull();
    expect(screen.queryByTestId('online-toggle')).not.toBeInTheDocument();
  });
});
