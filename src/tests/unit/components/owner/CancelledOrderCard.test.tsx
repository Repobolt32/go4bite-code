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

import CancelledOrderCard, {
  formatRefundFooter,
  getCancelledSourceLabel,
} from '@/components/owner/CancelledOrderCard';
import type { CancelledOrder, CancelledReturn } from '@/lib/cancelledOrdersRead';

function makeOrder(overrides: Partial<CancelledOrder> = {}): CancelledOrder {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    friendly_id: '#ORD-1163',
    order_status: 'cancelled',
    created_at: '2026-12-24T09:00:00.000Z',
    updated_at: '2026-12-24T09:05:00.000Z',
    customer_name: 'Priya Nair',
    customer_phone: '9876500011',
    delivery_address: '12 MG Road, Bengaluru',
    items: [{ id: 'i1', name: 'Paneer Bowl', quantity: 2, price: 110 }],
    total_amount: 220,
    delivery_fee: 0,
    payment_method: 'online',
    payment_status: 'paid',
    refund_status: null,
    refunded_amount: null,
    cancelled_by: 'customer',
    cancel_reason: 'Changed my mind',
    customer_help_message: null,
    cancellation_stage: 1,
    cancellation_refund_amount: 220,
    rider_id: 'rider-1',
    rider_phone: '999352681',
    riders: { name: 'Amit Kumar', phone: '999352681' },
    ...overrides,
  };
}

const pendingReturn: CancelledReturn = {
  order_id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  status: 'pending',
  created_at: '2026-12-24T09:10:00.000Z',
  confirmed_by: null,
  handed_back_at: null,
  force_closed_at: null,
  penalty_amount: null,
  penalty_reason: null,
};

describe('CancelledOrderCard (#198, #199)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Case 1 renders RETURN PENDING pill, expanded accordions, order details with prices and total, source/reason, rider bar, handoff controls, and footer', async () => {
    render(<CancelledOrderCard order={makeOrder()} returnRow={pendingReturn} />);

    expect(screen.getByTestId('cancelled-status-pill')).toHaveTextContent('RETURN PENDING');
    expect(screen.getByTestId('cancelled-order-card')).toHaveAttribute('data-case', '1');
    expect(screen.getByText(/CANCELLED/)).toBeInTheDocument();

    // Order details default expanded: customer • phone, address, items with line price, total
    expect(screen.getByText('Priya Nair • 9876500011')).toBeInTheDocument();
    expect(screen.getByText('12 MG Road, Bengaluru')).toBeInTheDocument();
    expect(screen.getByText('2x Paneer Bowl')).toBeInTheDocument();
    expect(screen.getAllByText('₹220').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Total: ₹220')).toBeInTheDocument();

    // Source & Reason default expanded
    expect(screen.getByText('Customer cancelled')).toBeInTheDocument();
    expect(screen.getByText('Changed my mind')).toBeInTheDocument();

    // Rider status bar
    const riderBar = screen.getByTestId('cancelled-rider-status');
    expect(riderBar).toHaveTextContent(
      'Rider: Amit Kumar (999352681) • Returning items',
    );

    // Handoff controls + single Return Code code
    expect(screen.getByRole('button', { name: 'Confirm food returned' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm with penalty' })).toBeInTheDocument();
    expect(await screen.findByTestId('return-otp-code')).toHaveTextContent('4821');

    expect(screen.getByTestId('cancelled-refund-footer')).toHaveTextContent(
      'PAYMENT STATUS: REFUND QUEUED (₹220) • Paid online',
    );
  });

  it('collapses the other accordions when the penalty panel opens', () => {
    render(<CancelledOrderCard order={makeOrder()} returnRow={pendingReturn} />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with penalty' }));
    expect(screen.getByTestId('penalty-panel')).toBeInTheDocument();

    const detailsButton = screen.getByRole('button', { name: /Order details/i });
    const sourceButton = screen.getByRole('button', { name: /Cancel Source & Reason/i });
    expect(detailsButton).toHaveAttribute('aria-expanded', 'false');
    expect(sourceButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('Case 2 read-only renders CANCELLED pill, collapsed accordions, no rider bar/return code/actions, and settled footer', () => {
    render(
      <CancelledOrderCard
        order={makeOrder({
          payment_status: 'refunded',
          refund_status: 'refunded',
          refunded_amount: 310,
          cancellation_refund_amount: 310,
          total_amount: 310,
          riders: null,
          rider_id: null,
        })}
      />,
    );

    expect(screen.getByTestId('cancelled-status-pill')).toHaveTextContent('CANCELLED');
    expect(screen.getByTestId('cancelled-order-card')).toHaveAttribute('data-case', '2');
    expect(screen.queryByTestId('cancelled-rider-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('return-otp-code')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm food returned' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm with penalty' })).not.toBeInTheDocument();

    const detailsButton = screen.getByRole('button', { name: /Order details/i });
    const sourceButton = screen.getByRole('button', { name: /Cancel Source & Reason/i });
    expect(detailsButton).toHaveAttribute('aria-expanded', 'false');
    expect(sourceButton).toHaveAttribute('aria-expanded', 'false');

    // Header still shows the total
    expect(screen.getAllByText('₹310').length).toBeGreaterThanOrEqual(1);

    expect(screen.getByTestId('cancelled-refund-footer')).toHaveTextContent(
      'PAYMENT STATUS: REFUNDED (₹310) • Paid online',
    );

    fireEvent.click(detailsButton);
    expect(screen.getByText('Priya Nair • 9876500011')).toBeInTheDocument();
  });

  it('highlighted cards apply the red border and pale pink ring and open accordions', () => {
    const order = makeOrder({ payment_status: 'refunded', refund_status: 'refunded' });
    render(<CancelledOrderCard order={order} highlighted />);

    const card = screen.getByTestId('cancelled-order-card');
    expect(card).toHaveAttribute('data-highlighted', 'true');
    expect(card.className).toContain('border-[#E61D49]');
    expect(card.className).toContain('ring-2');
    expect(card.className).toContain('ring-[#E61D49]');
    expect(screen.getByRole('button', { name: /Order details/i })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('uses a neutral fallback when reason or source is missing', () => {
    render(<CancelledOrderCard order={makeOrder({ cancelled_by: 'unknown_source', cancel_reason: '   ' })} />);
    fireEvent.click(screen.getByRole('button', { name: /Cancel Source & Reason/i }));
    expect(screen.getByText(/Source:/).parentElement).toHaveTextContent('Source: Cancelled');
    expect(screen.getByText(/Reason:/).parentElement).toHaveTextContent(
      'Reason: No reason provided',
    );
  });
});

describe('getCancelledSourceLabel', () => {
  it.each([
    ['customer', 'Customer cancelled'],
    ['customer_unreachable', 'Customer unreachable'],
    ['owner', 'Restaurant cancelled'],
    ['admin', 'Admin cancelled'],
    ['auto', 'Auto-cancelled (timeout)'],
    ['mystery', 'Cancelled'],
    [null, 'Cancelled'],
  ])('maps %s → %s', (input, expected) => {
    expect(getCancelledSourceLabel(input)).toBe(expected);
  });
});

describe('formatRefundFooter', () => {
  it('labels COD as no refund due', () => {
    expect(
      formatRefundFooter({
        payment_method: 'cod',
        payment_status: 'pending',
        refund_status: null,
        refunded_amount: null,
        cancellation_refund_amount: 0,
      }),
    ).toBe('NO REFUND DUE (COD)');
  });

  it('labels queued refunds', () => {
    expect(
      formatRefundFooter({
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: null,
        refunded_amount: null,
        cancellation_refund_amount: 220,
      }),
    ).toBe('REFUND QUEUED (₹220) • Paid online');
  });

  it('labels processing refunds', () => {
    expect(
      formatRefundFooter({
        payment_method: 'online',
        payment_status: 'refund_processing',
        refund_status: null,
        refunded_amount: null,
        cancellation_refund_amount: 220,
      }),
    ).toBe('REFUND PROCESSING (₹220) • Paid online');
  });

  it('labels failed refunds', () => {
    expect(
      formatRefundFooter({
        payment_method: 'online',
        payment_status: 'paid',
        refund_status: 'failed',
        refunded_amount: null,
        cancellation_refund_amount: 220,
      }),
    ).toBe('REFUND FAILED (₹220) • Paid online');
  });

  it('labels refunded orders with the refunded amount', () => {
    expect(
      formatRefundFooter({
        payment_method: 'online',
        payment_status: 'refunded',
        refund_status: null,
        refunded_amount: 310,
        cancellation_refund_amount: 310,
      }),
    ).toBe('REFUNDED (₹310) • Paid online');
  });

  it('never guesses UPI or card', () => {
    const line = formatRefundFooter({
      payment_method: 'online',
      payment_status: 'requires_refund',
      refund_status: null,
      refunded_amount: null,
      cancellation_refund_amount: 220,
    });
    expect(line).not.toMatch(/UPI|card/i);
    expect(line).toContain('Paid online');
  });
});
