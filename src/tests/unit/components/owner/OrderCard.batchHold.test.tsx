import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import OrderCard from '@/components/owner/OrderCard';
import { toOrderRecord, type OrderRow, type OrderRecord } from '@/types/orders';

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/app/actions/rapidoDropActions', () => ({
  createRapidoDropUrl: vi.fn(),
}));

function makeOrder(overrides: Record<string, unknown> = {}): OrderRecord {
  const base = toOrderRecord({
    id: '11111111-2222-3333-4444-555555555555',
    friendly_id: '#GR-1001',
    customer_name: 'Hold Customer',
    customer_phone: '9876543210',
    delivery_address: '123 Test St',
    order_status: 'preparing',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 500,
    items: [{ name: 'Test Item', quantity: 2, price: 250 }],
    created_at: '2026-05-19T10:00:00Z',
    updated_at: '2026-05-19T10:00:00Z',
    batch_id: 'abcdef12-3456-4789-8abc-def012345678',
    batch_index: 1,
    distance_km: 1.5,
    lat: 24.8,
    lng: 85.02,
    rider_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    rider_phone: '9999999999',
    ...overrides,
  } as unknown as OrderRow);
  return base;
}

const handlers = {
  onAccept: vi.fn(),
  onFoodReady: vi.fn(),
  onDispatch: vi.fn(),
  onMarkDelivered: vi.fn(),
};

function withHold(order: OrderRecord, expiresAt: string, activeOrderId = order.id): OrderRecord {
  return {
    ...order,
    batch_hold: {
      id: 'hold-id',
      batch_id: order.batch_id ?? 'abcdef12-3456-4789-8abc-def012345678',
      active_order_id: activeOrderId,
      candidate_order_id: 'candidate-id',
      started_at: new Date(Date.parse(expiresAt) - 300_000).toISOString(),
      expires_at: expiresAt,
    },
  };
}

describe('Owner OrderCard restaurant hold state (#235)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: null }),
      }),
    );
  });

  it('shows the hold waiting state with the short batch reference for a live hold', () => {
    const order = withHold(makeOrder(), new Date(Date.now() + 180_000).toISOString());
    render(<OrderCard order={order} updating={false} {...handlers} />);
    const state = screen.getByTestId('owner-batch-hold-state');
    expect(state).toHaveTextContent('Restaurant hold — pair waiting for both orders ready');
    expect(state).toHaveTextContent('batch abcdef12');
  });

  it('shows the hold state on the candidate parcel as well', () => {
    const candidate = withHold(
      makeOrder({ id: 'candidate-order-id', batch_index: 2 }),
      new Date(Date.now() + 180_000).toISOString(),
      'active-order-id',
    );
    render(<OrderCard order={candidate} updating={false} {...handlers} />);
    expect(screen.getByTestId('owner-batch-hold-state')).toBeInTheDocument();
  });

  it('hides the hold state once the hold has expired', () => {
    const order = withHold(makeOrder(), new Date(Date.now() - 1_000).toISOString());
    render(<OrderCard order={order} updating={false} {...handlers} />);
    expect(screen.queryByTestId('owner-batch-hold-state')).not.toBeInTheDocument();
  });

  it('omits the hold state when no hold is attached', () => {
    render(<OrderCard order={makeOrder()} updating={false} {...handlers} />);
    expect(screen.queryByTestId('owner-batch-hold-state')).not.toBeInTheDocument();
  });
});
