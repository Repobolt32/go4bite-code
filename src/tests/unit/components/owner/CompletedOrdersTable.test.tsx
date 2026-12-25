import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { CompletedOrder, CompletedOrdersPage } from '@/lib/completedOrdersRead';
import CompletedOrdersTable from '@/components/owner/CompletedOrdersTable';

function makeCompletedOrder(overrides: Partial<CompletedOrder> = {}): CompletedOrder {
  return {
    id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    friendly_id: 'ORD-101',
    order_status: 'delivered',
    created_at: '2026-12-21T09:00:00.000Z',
    delivered_at: '2026-12-21T09:40:00.000Z',
    auto_completed_at: null,
    customer_name: 'Asha',
    customer_phone: '9876543210',
    delivery_address: '10 Main St',
    items: [
      { id: 'i1', name: 'Dosa', quantity: 2, price: 80 },
      { id: 'i2', name: 'Chai', quantity: 1, price: 40 },
    ],
    total_amount: 200,
    payment_method: 'online',
    payment_status: 'paid',
    refund_status: null,
    refunded_amount: null,
    cancelled_by: null,
    cancellation_refund_amount: null,
    cancellation_stage: null,
    rider_id: '22222222-2222-4222-8222-222222222222',
    rider_phone: '9111111111',
    manual_dispatch: false,
    delivery_override_at: null,
    riders: { name: 'Ravi', phone: '9111111111' },
    ...overrides,
  };
}

function makePage(overrides: Partial<CompletedOrdersPage> = {}): CompletedOrdersPage {
  return {
    orders: [makeCompletedOrder()],
    query: '',
    page: 1,
    nextPage: null,
    start: '2026-12-18',
    end: '2026-12-24',
    ...overrides,
  };
}

describe('CompletedOrdersTable — All Orders read-only log (#201)', () => {
  it('renders loading state while fetching All Orders', () => {
    render(<CompletedOrdersTable data={null} loading={true} />);

    expect(screen.getByRole('status')).toHaveTextContent(/Loading all orders/i);
  });

  it('renders error state with Retry button and invokes onRetry when clicked', () => {
    const onRetry = vi.fn();
    render(
      <CompletedOrdersTable
        data={null}
        loading={false}
        error="Failed to load all orders."
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText('Failed to load all orders.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders empty state when there are no orders in range', () => {
    render(<CompletedOrdersTable data={makePage({ orders: [] })} />);

    expect(screen.getByText(/No orders in this range/i)).toBeInTheDocument();
  });

  it('renders delivered and settled cancelled rows read-only with honest payment/refund labels and Auto-completed signal', () => {
    const manualOrder = makeCompletedOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      friendly_id: 'ORD-101',
      customer_name: 'Asha',
      customer_phone: '9876543210',
      auto_completed_at: null,
      riders: { name: 'Ravi', phone: '9111111111' },
    });
    const autoOrder = makeCompletedOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      friendly_id: 'ORD-102',
      customer_name: 'Bala',
      customer_phone: '9888877777',
      items: [{ id: 'i3', name: 'Idli', quantity: 3, price: 60 }],
      total_amount: 180,
      payment_method: 'cod',
      payment_status: 'pending',
      auto_completed_at: '2026-12-21T10:15:00.000Z',
      delivered_at: '2026-12-21T10:15:00.000Z',
      rider_id: null,
      rider_phone: null,
      riders: null,
      manual_dispatch: true,
      delivery_override_at: '2026-12-21T10:14:00.000Z',
    });
    const cancelledRefunded = makeCompletedOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
      friendly_id: 'ORD-103',
      order_status: 'cancelled',
      delivered_at: null,
      customer_name: 'Chitra',
      customer_phone: '9777766666',
      total_amount: 310,
      payment_method: 'online',
      payment_status: 'refunded',
      refund_status: 'refunded',
      refunded_amount: 310,
      cancellation_refund_amount: 310,
      cancelled_by: 'owner',
      rider_id: null,
      rider_phone: null,
      riders: null,
    });
    const cancelledCod = makeCompletedOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
      friendly_id: 'ORD-104',
      order_status: 'cancelled',
      delivered_at: null,
      customer_name: 'Dev',
      customer_phone: '9666655555',
      total_amount: 150,
      payment_method: 'cod',
      payment_status: 'pending',
      cancellation_refund_amount: 0,
      cancelled_by: 'owner',
      rider_id: null,
      rider_phone: null,
      riders: null,
    });

    render(
      <CompletedOrdersTable
        data={makePage({ orders: [manualOrder, autoOrder, cancelledRefunded, cancelledCod] })}
      />,
    );

    expect(screen.getByRole('heading', { name: /All Orders \(4\)/i })).toBeInTheDocument();
    expect(screen.getByTestId('all-orders-section')).toBeInTheDocument();

    const rows = screen.getAllByTestId('all-orders-row');
    expect(rows).toHaveLength(4);

    const row1 = within(rows[0]);
    expect(row1.getByText('#ORD-101')).toBeInTheDocument();
    expect(row1.getByText('Asha')).toBeInTheDocument();
    expect(row1.getByText('9876543210')).toBeInTheDocument();
    expect(row1.queryByRole('link', { name: '9876543210' })).not.toBeInTheDocument();
    expect(row1.getByText('2x Dosa, 1x Chai')).toBeInTheDocument();
    expect(row1.getByText('₹200')).toBeInTheDocument();
    expect(row1.getByText('Paid online')).toBeInTheDocument();
    expect(row1.getByText(/Ravi/)).toBeInTheDocument();
    expect(row1.queryByText('Auto-completed')).not.toBeInTheDocument();

    const row2 = within(rows[1]);
    expect(row2.getByText('Auto-completed')).toBeInTheDocument();
    expect(row2.getByText('COD')).toBeInTheDocument();
    expect(row2.getByText(/Manual dispatch/i)).toBeInTheDocument();
    expect(row2.getByText(/Owner override/i)).toBeInTheDocument();

    const row3 = within(rows[2]);
    expect(row3.getByText('Cancelled')).toBeInTheDocument();
    expect(row3.getByTestId('all-orders-refund-line')).toHaveTextContent(
      'REFUNDED (₹310) • Paid online',
    );

    const row4 = within(rows[3]);
    expect(row4.getByText('Cancelled')).toBeInTheDocument();
    expect(row4.getByTestId('all-orders-refund-line')).toHaveTextContent(
      'NO REFUND DUE (COD)',
    );

    // Read-only: no action buttons anywhere in the log.
    expect(within(screen.getByTestId('all-orders-section')).queryAllByRole('button')).toHaveLength(0);
  });

  it('exposes search and date range controls and reflects empty search results', () => {
    const onSearchValueChange = vi.fn();
    const onRangeSelect = vi.fn();
    render(
      <CompletedOrdersTable
        data={makePage({ orders: [], query: 'zzz' })}
        searchValue="zzz"
        onSearchValueChange={onSearchValueChange}
        range={{ start: '2026-12-18', end: '2026-12-24' }}
        onRangeSelect={onRangeSelect}
      />,
    );

    const input = screen.getByTestId('all-orders-search-input');
    expect(input).toHaveValue('zzz');
    fireEvent.click(screen.getByTestId('all-orders-search-clear'));
    expect(onSearchValueChange).toHaveBeenCalledWith('');

    expect(screen.getByTestId('report-range-trigger')).toBeInTheDocument();
    expect(screen.getByText('No orders in this range')).toBeInTheDocument();
    expect(screen.getByText(/No orders match/i)).toBeInTheDocument();
  });

  it('renders Load more when nextPage is present and handles loading/error states', () => {
    const onLoadMore = vi.fn();
    const { rerender } = render(
      <CompletedOrdersTable data={makePage({ nextPage: 2 })} onLoadMore={onLoadMore} />,
    );

    const loadMoreBtn = screen.getByRole('button', { name: /Load more/i });
    fireEvent.click(loadMoreBtn);
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    rerender(
      <CompletedOrdersTable
        data={makePage({ nextPage: 2 })}
        onLoadMore={onLoadMore}
        loadingMore={true}
        loadMoreError="Failed to load more orders."
      />,
    );

    expect(screen.getByRole('button', { name: /Loading/i })).toBeDisabled();
    expect(screen.getByText('Failed to load more orders.')).toBeInTheDocument();
  });
});
