import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import OrderCard from '@/components/owner/OrderCard';
import { toOrderRecord, type OrderRow } from '@/types/orders';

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

function makeOrder(overrides: Partial<OrderRow> = {}) {
  return toOrderRecord({
    id: '11111111-2222-3333-4444-555555555555',
    friendly_id: '#GR-1001',
    customer_name: 'Combined Customer',
    customer_phone: '9876543210',
    delivery_address: '123 Test St',
    order_status: 'ready',
    payment_status: 'paid',
    payment_method: 'online',
    total_amount: 500,
    items: [{ name: 'Test Item', quantity: 2, price: 250 }],
    created_at: '2026-05-19T10:00:00Z',
    updated_at: '2026-05-19T10:00:00Z',
    batch_id: 'batch-1',
    batch_index: 1,
    distance_km: 1.5,
    lat: 24.8,
    lng: 85.02,
    rider_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    rider_phone: '9999999999',
    ...overrides,
  } as unknown as OrderRow);
}

const handlers = {
  onAccept: vi.fn(),
  onFoodReady: vi.fn(),
  onDispatch: vi.fn(),
  onMarkDelivered: vi.fn(),
};

describe('Owner OrderCard combined batch banner', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: null }),
      }),
    );
  });

  it('labels a stop-1 parcel with its actual batch index and stop count', () => {
    render(
      <OrderCard
        order={makeOrder({ batch_index: 1 })}
        updating={false}
        batchStopCount={2}
        {...handlers}
      />,
    );
    expect(screen.getByText('Combined · Stop 1 of 2 — tap Dispatch')).toBeInTheDocument();
  });

  it('labels a stop-2 parcel with its actual batch index and stop count', () => {
    render(
      <OrderCard
        order={makeOrder({ batch_index: 2 })}
        updating={false}
        batchStopCount={2}
        {...handlers}
      />,
    );
    expect(screen.getByText('Combined · Stop 2 of 2 — tap Dispatch')).toBeInTheDocument();
  });

  it('exposes no manual merge, combine, or recommendation controls', () => {
    render(
      <OrderCard
        order={makeOrder({ batch_id: null, batch_index: null, rider_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })}
        updating={false}
        {...handlers}
      />,
    );
    expect(screen.queryByRole('button', { name: /Merge into 1 trip/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Combine with/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/RECOMMEND/i)).not.toBeInTheDocument();
  });
});
