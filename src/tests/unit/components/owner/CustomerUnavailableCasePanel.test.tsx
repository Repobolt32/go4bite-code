import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const actions = vi.hoisted(() => ({
  getCustomerUnavailableCaseReview: vi.fn(),
  openCustomerUnavailableDispute: vi.fn(),
  closeCustomerUnavailableDispute: vi.fn(),
}));

vi.mock('@/app/actions/customerUnavailableActions', () => actions);

import CustomerUnavailableCasePanel from '@/components/owner/CustomerUnavailableCasePanel';

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

function makeReview(overrides: Record<string, unknown> = {}) {
  return {
    orderId: ORDER_ID,
    caseId: 'case-1',
    status: 'declared',
    outcome: 'customer_unavailable',
    waitStartedAt: '2026-12-31T10:00:00.000Z',
    waitExpiresAt: '2026-12-31T10:07:00.000Z',
    declaredAt: '2026-12-31T10:08:00.000Z',
    resolvedAt: '2026-12-31T10:08:00.000Z',
    disputeStatus: 'none',
    disputeOpenedAt: null,
    disputeClosedAt: null,
    attempts: [
      { sequence: 1, attempted_at: '2026-12-31T10:01:00.000Z' },
      { sequence: 2, attempted_at: '2026-12-31T10:03:00.000Z' },
    ],
    alert: {
      status: 'sent',
      attempts: 1,
      sent_at: '2026-12-31T10:00:05.000Z',
      provider_message_id: 'msg-1',
      last_error: null,
      state: 'sent' as const,
    },
    evidence: {
      available: true,
      purged: false,
      purged_at: null,
      uploaded_at: '2026-12-31T10:08:00.000Z',
      content_type: 'image/png',
      size: 1234,
      signed_url: 'https://signed.example/evidence',
      signed_url_expires_in: 60,
    },
    timeline: [
      { key: 'arrival', label: 'Arrived at customer location', at: '2026-12-31T09:55:00.000Z' },
      { key: 'call_attempt_1', label: 'Call attempt 1', at: '2026-12-31T10:01:00.000Z' },
      { key: 'wait_started', label: 'Wait started', at: '2026-12-31T10:00:00.000Z' },
      { key: 'declared', label: 'Declared customer unavailable', at: '2026-12-31T10:08:00.000Z' },
    ],
    financial: {
      totalAmount: 500,
      deliveryFee: 40,
      refundAmount: 440,
      paymentMethod: 'online',
      paymentStatus: 'refunded',
      refundStatus: 'refunded',
      refundedAmount: 440,
      cancellationStage: 3,
      riderEarning: 40,
      riderBasePay: 40,
      riderReturnPay: 0,
      riderPeakPay: 0,
      returnStatus: 'pending',
      returnLegEarning: 30,
      returnCreatedAt: '2026-12-31T10:08:00.000Z',
    },
    ...overrides,
  };
}

describe('CustomerUnavailableCasePanel (#239/#240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.getCustomerUnavailableCaseReview.mockResolvedValue({ success: true, data: makeReview() });
    actions.openCustomerUnavailableDispute.mockResolvedValue({
      success: true,
      data: {
        disputeStatus: 'open',
        disputeOpenedAt: '2026-12-31T11:00:00.000Z',
        disputeClosedAt: null,
      },
    });
    actions.closeCustomerUnavailableDispute.mockResolvedValue({
      success: true,
      data: {
        disputeStatus: 'closed',
        disputeOpenedAt: '2026-12-31T11:00:00.000Z',
        disputeClosedAt: '2026-12-31T12:00:00.000Z',
      },
    });
  });

  it('renders timeline, attempt count/times, wait/declaration times, alert status, signed evidence link and financial outcome', async () => {
    render(<CustomerUnavailableCasePanel orderId={ORDER_ID} />);

    expect(await screen.findByTestId('cu-attempt-count')).toHaveTextContent('2');
    expect(screen.getByTestId('cu-attempt-times')).toHaveTextContent('Attempt 1');
    expect(screen.getByTestId('cu-attempt-times')).toHaveTextContent('Attempt 2');
    expect(screen.getByTestId('cu-wait-start')).toBeInTheDocument();
    expect(screen.getByTestId('cu-wait-expires')).toBeInTheDocument();
    expect(screen.getByTestId('cu-declared-at')).toBeInTheDocument();
    expect(screen.getByTestId('cu-resolved-at')).toBeInTheDocument();
    expect(screen.getByTestId('cu-alert-status')).toHaveTextContent('Sent');
    expect(screen.getByTestId('cu-timeline-arrival')).toBeInTheDocument();
    expect(screen.getByTestId('cu-timeline-declared')).toBeInTheDocument();
    expect(screen.getByTestId('cu-evidence-link')).toHaveAttribute(
      'href',
      'https://signed.example/evidence',
    );
    expect(screen.getByTestId('cu-total-amount')).toHaveTextContent('₹500');
    expect(screen.getByTestId('cu-refund-amount')).toHaveTextContent('₹440');
    expect(screen.getByTestId('cu-rider-payout')).toHaveTextContent('₹40 (₹40 / ₹0 / ₹0)');
    expect(screen.getByTestId('cu-return-outcome')).toHaveTextContent('pending · return pay ₹30');
  });

  it('shows purged evidence state after retention', async () => {
    actions.getCustomerUnavailableCaseReview.mockResolvedValue({
      success: true,
      data: makeReview({
        evidence: {
          available: false,
          purged: true,
          purged_at: '2027-01-08T00:00:00.000Z',
          uploaded_at: '2026-12-31T10:08:00.000Z',
          content_type: 'image/png',
          size: 1234,
          signed_url: null,
          signed_url_expires_in: null,
        },
      }),
    });
    render(<CustomerUnavailableCasePanel orderId={ORDER_ID} />);
    expect(await screen.findByTestId('cu-evidence-purged')).toHaveTextContent(
      'Evidence purged on',
    );
    expect(screen.queryByTestId('cu-evidence-link')).not.toBeInTheDocument();
  });

  it('opens and closes a dispute from the case review', async () => {
    render(<CustomerUnavailableCasePanel orderId={ORDER_ID} />);
    const openBtn = await screen.findByTestId('cu-dispute-open-btn');
    fireEvent.click(openBtn);
    await waitFor(() =>
      expect(actions.openCustomerUnavailableDispute).toHaveBeenCalledWith(ORDER_ID),
    );
    expect(await screen.findByTestId('cu-dispute-status')).toHaveTextContent('open');

    fireEvent.click(screen.getByTestId('cu-dispute-close-btn'));
    await waitFor(() =>
      expect(actions.closeCustomerUnavailableDispute).toHaveBeenCalledWith(ORDER_ID),
    );
    expect(await screen.findByTestId('cu-dispute-status')).toHaveTextContent('closed');
    expect(screen.getByTestId('cu-dispute-open-btn')).toBeInTheDocument();
  });

  it('shows an error when loading the case fails', async () => {
    actions.getCustomerUnavailableCaseReview.mockResolvedValue({
      success: false,
      error: 'No customer-unavailable case for this order',
    });
    render(<CustomerUnavailableCasePanel orderId={ORDER_ID} />);
    expect(await screen.findByTestId('customer-unavailable-case-panel')).toHaveTextContent(
      'No customer-unavailable case for this order',
    );
  });
});
