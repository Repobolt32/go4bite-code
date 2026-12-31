import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const getCase = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions/customerUnavailableActions', () => ({
  getRiderCustomerUnavailableCase: getCase,
}));

import RiderCustomerUnavailableCaseCard from '@/components/rider/RiderCustomerUnavailableCaseCard';

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const TOKEN = 'rider-token';

function baseView(overrides: Record<string, unknown> = {}) {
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
    attempts: [{ sequence: 1, attemptedAt: '2026-12-31T10:01:00.000Z' }],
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
    ...overrides,
  };
}

describe('RiderCustomerUnavailableCaseCard (#239/#240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows case status, attempts, alert, declaration time and a signed evidence link', async () => {
    getCase.mockResolvedValue({ success: true, data: baseView() });
    render(<RiderCustomerUnavailableCaseCard orderId={ORDER_ID} sessionToken={TOKEN} />);

    expect(await screen.findByTestId(`rider-case-card-${ORDER_ID}`)).toBeInTheDocument();
    expect(getCase).toHaveBeenCalledWith(TOKEN, ORDER_ID);
    expect(screen.getByTestId(`rider-case-status-${ORDER_ID}`)).toHaveTextContent('declared');
    expect(screen.getByTestId(`rider-case-attempts-${ORDER_ID}`)).toHaveTextContent('1');
    expect(screen.getByTestId(`rider-case-alert-${ORDER_ID}`)).toHaveTextContent(
      'Restaurant alert sent',
    );
    expect(screen.getByTestId(`rider-case-declared-${ORDER_ID}`)).toBeInTheDocument();
    const link = screen.getByTestId(`rider-case-evidence-link-${ORDER_ID}`);
    expect(link).toHaveAttribute('href', 'https://signed.example/evidence');
  });

  it('shows purged evidence after retention without a link', async () => {
    getCase.mockResolvedValue({
      success: true,
      data: baseView({
        status: 'resolved',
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
    render(<RiderCustomerUnavailableCaseCard orderId={ORDER_ID} sessionToken={TOKEN} />);

    await waitFor(() =>
      expect(screen.getByTestId(`rider-case-evidence-${ORDER_ID}`)).toHaveTextContent(
        'Evidence purged after retention period',
      ),
    );
    expect(screen.queryByTestId(`rider-case-evidence-link-${ORDER_ID}`)).not.toBeInTheDocument();
  });

  it('renders nothing when the case lookup fails', async () => {
    getCase.mockResolvedValue({ success: false, error: 'Not authorized' });
    const { container } = render(
      <RiderCustomerUnavailableCaseCard orderId={ORDER_ID} sessionToken={TOKEN} />,
    );
    await waitFor(() => expect(getCase).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
