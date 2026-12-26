import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/app/actions/returnOtpActions', () => ({
  getOrderReturnOtp: vi.fn().mockResolvedValue({
    success: true,
    data: { otp: '4821', expiresAt: new Date(Date.now() + 60_000).toISOString(), attempts: 0, lockedUntil: null },
  }),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  confirmFoodReturn: vi.fn().mockResolvedValue({ success: true }),
  forceCloseReturn: vi.fn().mockResolvedValue({ success: true }),
}));

import CancelledOrdersSection from '@/components/owner/CancelledOrdersSection';
import type { CancelledOrder, CancelledOrdersPage } from '@/lib/cancelledOrdersRead';

function makeOrder(
  id: string,
  overrides: Partial<CancelledOrder> = {},
): CancelledOrder {
  return {
    id,
    friendly_id: `#ORD-${id.slice(0, 3)}`,
    order_status: 'cancelled',
    created_at: '2026-12-24T09:00:00.000Z',
    updated_at: '2026-12-24T09:05:00.000Z',
    customer_name: 'Test Customer',
    customer_phone: '9876500011',
    delivery_address: '12 MG Road',
    items: [{ id: 'i1', name: 'Paneer Bowl', quantity: 1, price: 220 }],
    total_amount: 220,
    delivery_fee: 0,
    payment_method: 'online',
    payment_status: 'requires_refund',
    refund_status: null,
    refunded_amount: null,
    cancelled_by: 'customer',
    cancel_reason: 'Changed mind',
    customer_help_message: null,
    cancellation_stage: 1,
    cancellation_refund_amount: 220,
    rider_id: 'rider-1',
    rider_phone: '999352681',
    riders: { name: 'Amit Kumar', phone: '999352681' },
    ...overrides,
  };
}

function makePage(overrides: Partial<CancelledOrdersPage> = {}): CancelledOrdersPage {
  return {
    orders: [],
    linkedOrder: null,
    highlightedId: null,
    returns: {},
    query: '',
    page: 1,
    nextPage: null,
    ...overrides,
  };
}

describe('CancelledOrdersSection (#198, #203)', () => {
  const onSearchValueChange = vi.fn();
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = scrollIntoView;
  });

  it('renders the Cancelled count, search input with clear control, Case 1 and Case 2 cards', () => {
    const unresolved = makeOrder('a1111111-1111-4111-8111-111111111111');
    const settled = makeOrder('b2222222-2222-4222-8222-222222222222', {
      payment_status: 'refunded',
      refund_status: 'refunded',
      refunded_amount: 220,
    });
    render(
      <CancelledOrdersSection
        data={makePage({
          orders: [unresolved, settled],
          returns: {
            [unresolved.id]: {
              order_id: unresolved.id,
              status: 'pending',
              created_at: '2026-12-24T09:10:00.000Z',
              confirmed_by: null,
              handed_back_at: null,
              force_closed_at: null,
              penalty_amount: null,
              penalty_reason: null,
            },
          },
        })}
        searchValue=""
        onSearchValueChange={onSearchValueChange}
      />,
    );

    expect(screen.getByText('Cancelled (2)')).toBeInTheDocument();
    expect(screen.getByTestId('cancelled-search-input')).toBeInTheDocument();

    const cards = screen.getAllByTestId('cancelled-order-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute('data-case', '1');
    expect(cards[1]).toHaveAttribute('data-case', '2');
    expect(screen.getAllByTestId('cancelled-status-pill')).toHaveLength(2);
    expect(screen.getAllByTestId('cancelled-refund-footer')[0]).toHaveTextContent('REFUND : QUEUED');
  });

  it('shows and wires the search clear control', () => {
    render(
      <CancelledOrdersSection
        data={makePage({ query: 'priya' })}
        searchValue="priya"
        onSearchValueChange={onSearchValueChange}
      />,
    );

    fireEvent.click(screen.getByTestId('cancelled-search-clear'));
    expect(onSearchValueChange).toHaveBeenCalledWith('');
  });

  it('shows a searching status while loading with no results', () => {
    render(
      <CancelledOrdersSection
        data={makePage()}
        searchValue="priya"
        onSearchValueChange={onSearchValueChange}
        searching
      />,
    );
    expect(screen.getByText('Searching cancelled orders...')).toBeInTheDocument();
  });

  it('distinguishes empty search results from an empty unresolved board', () => {
    const { unmount } = render(
      <CancelledOrdersSection
        data={makePage()}
        searchValue=""
        onSearchValueChange={onSearchValueChange}
      />,
    );
    expect(screen.getByText('No cancelled orders')).toBeInTheDocument();
    unmount();

    render(
      <CancelledOrdersSection
        data={makePage({ query: 'zzz' })}
        searchValue="zzz"
        onSearchValueChange={onSearchValueChange}
      />,
    );
    expect(screen.getByText('No cancelled orders match your search')).toBeInTheDocument();
  });

  it('renders an out-of-page linked order and highlights and scrolls to it', () => {
    const inPage = makeOrder('a1111111-1111-4111-8111-111111111111');
    const linked = makeOrder('c3333333-3333-4333-8333-333333333333', {
      friendly_id: '#ORD-LINK',
      payment_status: 'refunded',
      refund_status: 'refunded',
    });
    render(
      <CancelledOrdersSection
        data={makePage({ orders: [inPage], linkedOrder: linked, highlightedId: linked.id })}
        searchValue=""
        onSearchValueChange={onSearchValueChange}
      />,
    );

    const cards = screen.getAllByTestId('cancelled-order-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute('data-order-id', linked.id);
    expect(cards[0]).toHaveAttribute('data-highlighted', 'true');
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('renders Load more and load-more error when present', () => {
    const onLoadMore = vi.fn();
    render(
      <CancelledOrdersSection
        data={makePage({ orders: [makeOrder('a1111111-1111-4111-8111-111111111111')], nextPage: 2 })}
        searchValue=""
        onSearchValueChange={onSearchValueChange}
        onLoadMore={onLoadMore}
        loadMoreError="Failed to load more cancelled orders."
      />,
    );

    expect(screen.getByText('Failed to load more cancelled orders.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(onLoadMore).toHaveBeenCalled();
  });
});
