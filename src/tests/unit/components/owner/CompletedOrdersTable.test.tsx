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
    ...overrides,
  };
}

describe('CompletedOrdersTable', () => {
  it('renders loading state when loading initial completed orders', () => {
    render(<CompletedOrdersTable data={null} loading={true} />);

    expect(screen.getByRole('status')).toHaveTextContent(/Loading completed orders/i);
  });

  it('renders error state with Retry button and invokes onRetry when clicked', () => {
    const onRetry = vi.fn();
    render(
      <CompletedOrdersTable
        data={null}
        loading={false}
        error="Failed to load completed orders."
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText('Failed to load completed orders.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders empty state when there are no completed orders', () => {
    render(<CompletedOrdersTable data={makePage({ orders: [] })} />);

    expect(screen.getByText(/No completed orders/i)).toBeInTheDocument();
  });

  it('renders delivered order columns, payment badges, tel: link, rider/dispatch info, and explicit Auto-completed badge only when auto_completed_at is non-null', () => {
    const manualOrder = makeCompletedOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      friendly_id: 'ORD-101',
      customer_name: 'Asha',
      customer_phone: '9876543210',
      payment_method: 'online',
      payment_status: 'paid',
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
    const unpaidOrder = makeCompletedOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
      friendly_id: 'ORD-103',
      customer_name: 'Chitra',
      customer_phone: '9777766666',
      payment_method: 'online',
      payment_status: 'pending',
      auto_completed_at: null,
    });

    render(
      <CompletedOrdersTable
        data={makePage({ orders: [manualOrder, autoOrder, unpaidOrder] })}
      />,
    );

    expect(
      screen.getByRole('heading', { name: /Completed Orders \(3\)/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();

    const rows = screen.getAllByTestId('completed-order-row');
    expect(rows).toHaveLength(3);

    const row1 = within(rows[0]);
    expect(row1.getByText('#ORD-101')).toBeInTheDocument();
    expect(row1.getByText('Asha')).toBeInTheDocument();
    const phoneLink = row1.getByRole('link', { name: '9876543210' });
    expect(phoneLink).toHaveAttribute('href', 'tel:9876543210');
    expect(row1.getByText('2x Dosa, 1x Chai')).toBeInTheDocument();
    expect(row1.getByText('₹200')).toBeInTheDocument();
    expect(row1.getByText('PAID')).toBeInTheDocument();
    expect(row1.getByText(/Ravi/)).toBeInTheDocument();
    expect(row1.queryByText('Auto-completed')).not.toBeInTheDocument();

    const row2 = within(rows[1]);
    expect(row2.getByText('#ORD-102')).toBeInTheDocument();
    expect(row2.getByText('Auto-completed')).toBeInTheDocument();
    expect(row2.getByText('COD')).toBeInTheDocument();
    expect(row2.getByText(/Manual dispatch/i)).toBeInTheDocument();
    expect(row2.getByText(/Owner override/i)).toBeInTheDocument();

    const row3 = within(rows[2]);
    expect(row3.getByText('UNPAID')).toBeInTheDocument();
    expect(row3.queryByText('Auto-completed')).not.toBeInTheDocument();
  });

  it('renders Load more when nextPage is present and handles loading/error states', () => {
    const onLoadMore = vi.fn();
    const { rerender } = render(
      <CompletedOrdersTable
        data={makePage({ nextPage: 2 })}
        onLoadMore={onLoadMore}
      />,
    );

    const loadMoreBtn = screen.getByRole('button', { name: /Load more/i });
    fireEvent.click(loadMoreBtn);
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    rerender(
      <CompletedOrdersTable
        data={makePage({ nextPage: 2 })}
        onLoadMore={onLoadMore}
        loadingMore={true}
        loadMoreError="Failed to load more completed orders."
      />,
    );

    expect(screen.getByRole('button', { name: /Loading/i })).toBeDisabled();
    expect(screen.getByText('Failed to load more completed orders.')).toBeInTheDocument();
  });
});
