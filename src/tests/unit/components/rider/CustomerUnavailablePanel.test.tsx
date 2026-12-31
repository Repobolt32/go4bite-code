import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const actions = vi.hoisted(() => ({
  recordCustomerArrival: vi.fn(),
  recordCustomerCallAttempt: vi.fn(),
  startCustomerUnavailableWait: vi.fn(),
  uploadCustomerUnavailableEvidence: vi.fn(),
  declareCustomerUnavailable: vi.fn(),
}));

vi.mock('@/app/actions/customerUnavailableActions', () => actions);
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import CustomerUnavailablePanel from '@/components/rider/CustomerUnavailablePanel';

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const RIDER_ID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const TOKEN = 'rider-session-token';

function renderPanel(props: Partial<React.ComponentProps<typeof CustomerUnavailablePanel>> = {}) {
  return render(
    <CustomerUnavailablePanel
      orderId={ORDER_ID}
      riderId={RIDER_ID}
      sessionToken={TOKEN}
      customerPhone="9876543210"
      {...props}
    />,
  );
}

const activeCase = {
  id: 'case-1',
  status: 'active',
  outcome: null,
  wait_started_at: '2026-12-31T10:00:00.000Z',
  wait_expires_at: '2026-12-31T10:07:00.000Z',
  declared_at: null,
  resolved_at: null,
  alert_status: 'pending',
  alert_state: 'queued' as const,
  alert_error: null,
  evidence_available: false,
  evidence_purged: false,
  dispute_status: 'none',
};

describe('CustomerUnavailablePanel (#237/#238/#239)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.recordCustomerArrival.mockResolvedValue({
      success: true,
      data: { arrivalAt: '2026-12-31T09:55:00.000Z', arrivalLat: 24.8, arrivalLng: 85.0 },
    });
    actions.recordCustomerCallAttempt.mockResolvedValue({
      success: true,
      data: { attemptId: 'a1', sequence: 1, attemptedAt: '2026-12-31T09:56:00.000Z', attemptCount: 1 },
    });
    actions.startCustomerUnavailableWait.mockResolvedValue({
      success: true,
      data: {
        caseId: 'case-1',
        status: 'active',
        outcome: null,
        waitStartedAt: '2026-12-31T10:00:00.000Z',
        waitExpiresAt: '2026-12-31T10:07:00.000Z',
        declaredAt: null,
        resolvedAt: null,
        alertStatus: 'pending',
        existing: false,
      },
    });
    actions.uploadCustomerUnavailableEvidence.mockResolvedValue({ success: true, data: { caseId: 'case-1' } });
    actions.declareCustomerUnavailable.mockResolvedValue({
      success: true,
      data: { declaredAt: '2026-12-31T10:08:00.000Z' },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records arrival when the rider taps I have arrived', async () => {
    renderPanel();
    fireEvent.click(screen.getByTestId(`customer-arrived-btn-${ORDER_ID}`));
    await waitFor(() =>
      expect(actions.recordCustomerArrival).toHaveBeenCalledWith(TOKEN, ORDER_ID, RIDER_ID),
    );
    expect(await screen.findByText('Arrived at customer location')).toBeInTheDocument();
  });

  it('records a call attempt on tapping the customer phone link', async () => {
    renderPanel({ arrivalAt: '2026-12-31T09:55:00.000Z', attemptCount: 0 });
    const link = screen.getByTestId(`customer-call-link-${ORDER_ID}`);
    expect(link).toHaveAttribute('href', 'tel:9876543210');
    fireEvent.click(link);
    await waitFor(() =>
      expect(actions.recordCustomerCallAttempt).toHaveBeenCalledWith(TOKEN, ORDER_ID, RIDER_ID),
    );
    expect(await screen.findByTestId(`customer-attempt-count-${ORDER_ID}`)).toHaveTextContent(
      'Call attempts: 1',
    );
  });

  it('requires a call attempt before starting the customer-unavailable wait', async () => {
    renderPanel({ arrivalAt: '2026-12-31T09:55:00.000Z', attemptCount: 0 });
    fireEvent.click(screen.getByTestId(`customer-problem-btn-${ORDER_ID}`));
    const actionBtn = screen.getByTestId(`customer-unavailable-action-btn-${ORDER_ID}`);
    expect(actionBtn).toBeDisabled();
    expect(screen.getByText(/at least one call attempt/i)).toBeInTheDocument();
  });

  it('starts the wait after arrival + one attempt and shows the DB-clock countdown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
    renderPanel({
      arrivalAt: '2026-12-31T09:55:00.000Z',
      attemptCount: 1,
      serverNow: '2026-12-31T10:00:00.000Z',
    });
    fireEvent.click(screen.getByTestId(`customer-problem-btn-${ORDER_ID}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId(`customer-unavailable-action-btn-${ORDER_ID}`));
    });
    expect(actions.startCustomerUnavailableWait).toHaveBeenCalledWith(TOKEN, ORDER_ID, RIDER_ID);
    expect(screen.getByTestId(`customer-wait-countdown-${ORDER_ID}`)).toHaveTextContent('7:00');
    expect(screen.getByTestId(`customer-alert-status-${ORDER_ID}`)).toHaveTextContent(
      'Restaurant alert queued',
    );
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId(`customer-wait-countdown-${ORDER_ID}`)).toHaveTextContent('6:00');
  });

  it('shows an alert-not-sent notice and keeps the delivery action usable during the wait', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T10:01:00.000Z'));
    renderPanel({
      arrivalAt: '2026-12-31T09:55:00.000Z',
      attemptCount: 1,
      serverNow: '2026-12-31T10:01:00.000Z',
      caseSummary: { ...activeCase, alert_status: 'failed', alert_state: 'not_sent' },
    });
    expect(screen.getByTestId(`customer-alert-status-${ORDER_ID}`)).toHaveTextContent(
      'Alert not sent',
    );
    expect(screen.getByText('You can still deliver the order while waiting.')).toBeInTheDocument();
  });

  it('hides evidence upload and declaration until the wait has elapsed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T10:03:00.000Z'));
    renderPanel({
      arrivalAt: '2026-12-31T09:55:00.000Z',
      attemptCount: 2,
      serverNow: '2026-12-31T10:03:00.000Z',
      caseSummary: activeCase,
    });
    expect(screen.queryByTestId(`customer-evidence-input-${ORDER_ID}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`customer-declare-btn-${ORDER_ID}`)).not.toBeInTheDocument();
  });

  it('surfaces upload errors with a call-restaurant fallback', async () => {
    const nowIso = new Date().toISOString();
    const endedIso = new Date(Date.now() - 60_000).toISOString();
    actions.uploadCustomerUnavailableEvidence.mockResolvedValue({
      success: false,
      error: 'Upload failed. Please call the restaurant.',
    });
    renderPanel({
      arrivalAt: '2026-12-31T09:55:00.000Z',
      attemptCount: 2,
      serverNow: nowIso,
      caseSummary: { ...activeCase, wait_expires_at: endedIso },
    });
    const input = await screen.findByTestId(`customer-evidence-input-${ORDER_ID}`);
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.click(await screen.findByTestId(`customer-evidence-upload-btn-${ORDER_ID}`));
    const err = await screen.findByTestId(`customer-upload-error-${ORDER_ID}`);
    expect(err).toHaveTextContent('Upload failed. Please call the restaurant.');
    expect(err).toHaveTextContent(/call the restaurant/i);
  });

  it('requires two call attempts before declaring after evidence is uploaded', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T10:08:00.000Z'));
    renderPanel({
      arrivalAt: '2026-12-31T09:55:00.000Z',
      attemptCount: 1,
      serverNow: '2026-12-31T10:08:00.000Z',
      caseSummary: { ...activeCase, evidence_available: true },
    });
    expect(screen.getByTestId(`customer-declare-btn-${ORDER_ID}`)).toBeDisabled();
    expect(screen.getByTestId(`customer-declare-hint-${ORDER_ID}`)).toHaveTextContent(
      /at least 2 attempts/i,
    );
  });

  it('declares once elapsed, two attempts and evidence are present', async () => {
    const nowIso = new Date().toISOString();
    const endedIso = new Date(Date.now() - 60_000).toISOString();
    renderPanel({
      arrivalAt: '2026-12-31T09:55:00.000Z',
      attemptCount: 2,
      serverNow: nowIso,
      caseSummary: { ...activeCase, wait_expires_at: endedIso, evidence_available: true },
    });
    const btn = await screen.findByTestId(`customer-declare-btn-${ORDER_ID}`);
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    expect(await screen.findByTestId(`customer-declared-${ORDER_ID}`)).toBeInTheDocument();
    expect(actions.declareCustomerUnavailable).toHaveBeenCalledWith(TOKEN, ORDER_ID, RIDER_ID);
  });
});
