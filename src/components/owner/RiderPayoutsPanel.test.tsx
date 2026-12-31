import { render, screen, act, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import RiderPayoutsPanel from './RiderPayoutsPanel';
import type { OwnerSettlementRow, SettlementRequestSnapshot } from '@/lib/settlementLedger';

const mocks = vi.hoisted(() => ({
  getRiderSettlementOverview: vi.fn(),
  reserveRiderSettlement: vi.fn(),
  confirmRiderSettlement: vi.fn(),
  cancelRiderSettlement: vi.fn(),
  getRiderDebtHistory: vi.fn(),
  recordDebtRepayment: vi.fn(),
  recordDebtWaiver: vi.fn(),
  recordDebtCorrection: vi.fn(),
}));

vi.mock('@/app/actions/settlementActions', () => ({
  getRiderSettlementOverview: mocks.getRiderSettlementOverview,
  reserveRiderSettlement: mocks.reserveRiderSettlement,
  confirmRiderSettlement: mocks.confirmRiderSettlement,
  cancelRiderSettlement: mocks.cancelRiderSettlement,
}));

vi.mock('@/app/actions/debtAdjustmentActions', () => ({
  getRiderDebtHistory: mocks.getRiderDebtHistory,
  recordDebtRepayment: mocks.recordDebtRepayment,
  recordDebtWaiver: mocks.recordDebtWaiver,
  recordDebtCorrection: mocks.recordDebtCorrection,
}));

const baseRow = (overrides: Partial<OwnerSettlementRow> = {}): OwnerSettlementRow => ({
  rider_id: 'rider-1',
  rider_name: 'Test Rider',
  rider_phone: '9876543210',
  is_online: true,
  period_deliveries: 20,
  period_base_pay: 1500,
  period_return_pay: 200,
  period_peak_pay: 200,
  period_delivered_earnings: 1500,
  period_cancelled_earnings: 0,
  period_return_leg_earnings: 0,
  period_earnings: 1500,
  has_period_activity: true,
  outstanding_earnings: 1500,
  held_earnings: 0,
  unapplied_penalties: 0,
  debt_outstanding: 0,
  cash_payable: 1500,
  can_reserve: true,
  pending_settlement_id: null,
  pending_cash: null,
  pending_earnings: null,
  pending_penalties: null,
  pending_debt_in: null,
  pending_debt_out: null,
  pending_created_at: null,
  pending_notes: null,
  pending: null,
  last_payment_amount: null,
  last_payment_at: null,
  period_confirmed_cash: 0,
  ...overrides,
});

const pendingSnapshot = (overrides: Partial<SettlementRequestSnapshot> = {}): SettlementRequestSnapshot => ({
  id: 'pending-1',
  rider_id: 'rider-1',
  status: 'pending',
  origin: 'live',
  legacy_settlement_id: null,
  earnings_total: 1500,
  penalties_total: 0,
  debt_in: 0,
  debt_recovered: 0,
  debt_out: 0,
  cash_amount: 1500,
  notes: null,
  created_at: '2026-06-15T10:00:00.000Z',
  confirmed_at: null,
  confirmed_by: null,
  cancelled_at: null,
  payment: null,
  items: [],
  periods: [{ week_start: '2026-06-15', week_end: '2026-06-21', amount: 1500 }],
  ...overrides,
});

const debtHistory = (overrides: Partial<import('@/lib/debtAdjustments').RiderDebtHistory> = {}) => ({
  rider_id: 'rider-1',
  balance: 328,
  debt_outstanding: 328,
  debt_reserved: 0,
  debt_adjustable: 328,
  total: 3,
  movements: [
    {
      id: 'm1',
      rider_id: 'rider-1',
      movement_type: 'waiver' as const,
      amount: 228,
      signed_amount: -228,
      debt_delta: -228,
      reason: 'Goodwill',
      reference: null,
      reference_kind: null,
      reference_id: null,
      settlement_id: null,
      original_entry_id: null,
      recorded_by_role: 'owner',
      recorded_at: '2026-12-31T10:00:00.000Z',
      client_request_id: null,
      balance_after: 0,
      running_balance: 0,
    },
    {
      id: 'm2',
      rider_id: 'rider-1',
      movement_type: 'repayment' as const,
      amount: 100,
      signed_amount: -100,
      debt_delta: -100,
      reason: 'Cash received',
      reference: 'RCPT-1',
      reference_kind: null,
      reference_id: null,
      settlement_id: null,
      original_entry_id: null,
      recorded_by_role: 'owner',
      recorded_at: '2026-12-31T09:00:00.000Z',
      client_request_id: null,
      balance_after: 100,
      running_balance: 100,
    },
    {
      id: 'm3',
      rider_id: 'rider-1',
      movement_type: 'settlement_earnings_deduction' as const,
      amount: 600,
      signed_amount: -600,
      debt_delta: -600,
      reason: 'Settlement earnings deduction',
      reference: null,
      reference_kind: null,
      reference_id: null,
      settlement_id: 'settlement-1',
      original_entry_id: null,
      recorded_by_role: 'owner',
      recorded_at: '2026-12-30T09:00:00.000Z',
      client_request_id: null,
      balance_after: 328,
      running_balance: 328,
    },
  ],
  references: [
    {
      kind: 'entry' as const,
      id: 'm2',
      label: 'repayment',
      amount: 100,
      at: '2026-12-31T09:00:00.000Z',
      movement_type: 'repayment' as const,
    },
    {
      kind: 'penalty' as const,
      id: 'penalty-1',
      label: 'Late handback',
      amount: 150,
      at: '2026-12-30T08:00:00.000Z',
      movement_type: null,
    },
    {
      kind: 'settlement' as const,
      id: 'settlement-1',
      label: 'Settlement confirmed',
      amount: 600,
      at: '2026-12-30T09:00:00.000Z',
      movement_type: null,
    },
  ],
  ...overrides,
});

describe('RiderPayoutsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRiderDebtHistory.mockResolvedValue({ success: true, data: debtHistory() });
    mocks.recordDebtRepayment.mockResolvedValue({ success: true, data: { id: 'm-new' } });
    mocks.recordDebtWaiver.mockResolvedValue({ success: true, data: { id: 'm-new' } });
    mocks.recordDebtCorrection.mockResolvedValue({ success: true, data: { id: 'm-new' } });
    mocks.reserveRiderSettlement.mockResolvedValue({ success: true });
    mocks.confirmRiderSettlement.mockResolvedValue({ success: true });
    mocks.cancelRiderSettlement.mockResolvedValue({ success: true });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it('shows loading skeleton while fetching', () => {
    mocks.getRiderSettlementOverview.mockReturnValue(new Promise(() => {}));

    render(<RiderPayoutsPanel />);

    const loadingEls = document.querySelectorAll('.animate-pulse');
    expect(loadingEls.length).toBeGreaterThan(0);
  });

  it('shows empty state when there are no settlement rows', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({ success: true, data: [] });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('No rider payouts this week')).toBeInTheDocument();
  });

  it('shows the error banner on load failure instead of fake empty data', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: false,
      error: 'Could not load rider payouts',
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('payouts-error')).toHaveTextContent('Could not load rider payouts');
  });

  it('renders settlement rows for each rider', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [
        baseRow(),
        baseRow({
          rider_id: 'rider-2',
          rider_name: 'Second Rider',
          rider_phone: '9876543211',
          period_deliveries: 15,
          period_base_pay: 1200,
          period_return_pay: 150,
          period_peak_pay: 100,
          outstanding_earnings: 1450,
          cash_payable: 1450,
        }),
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('Rider Settlements')).toBeInTheDocument();
    expect(screen.getByText('Test Rider')).toBeInTheDocument();
    expect(screen.getByText('Second Rider')).toBeInTheDocument();
    expect(screen.getByText('9876543210')).toBeInTheDocument();
    expect(screen.getByText('9876543211')).toBeInTheDocument();
  });

  it('renders all table headers', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({ success: true, data: [baseRow()] });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    const thead = document.querySelector('thead');
    expect(thead).toBeTruthy();
    for (const header of [
      'Rider',
      'Orders',
      'Base pay',
      'Return pay',
      'Peak pay',
      'Cancelled',
      'Returns',
      'Outstanding',
      'Penalty',
      'Debt',
      'Final payable',
      'Paid this week',
      'Action',
    ]) {
      expect(within(thead!).getByText(header)).toBeInTheDocument();
    }
    expect(within(thead!).queryByText('Pickup')).not.toBeInTheDocument();
    expect(within(thead!).queryByText('Bonus')).not.toBeInTheDocument();
  });

  it('shows unknown period components as unknown instead of zero', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [
        baseRow({
          rider_id: 'rider-unknown',
          rider_name: 'Unknown Breakdown Rider',
          period_deliveries: 1,
          period_base_pay: null,
          period_return_pay: null,
          period_peak_pay: null,
          period_delivered_earnings: 100,
          outstanding_earnings: 100,
          cash_payable: 100,
        }),
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('base-pay-rider-unknown')).toHaveTextContent('—');
    expect(screen.getByTestId('return-pay-rider-unknown')).toHaveTextContent('—');
    expect(screen.getByTestId('peak-pay-rider-unknown')).toHaveTextContent('—');
    expect(screen.getByTestId('balance-rider-unknown')).toHaveTextContent('₹100');
  });

  it('renders period components, balances, and totals', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [
        baseRow({
          rider_id: 'rider-a',
          rider_name: 'A',
          rider_phone: '1',
          period_deliveries: 10,
          period_base_pay: 400,
          period_return_pay: 60,
          period_peak_pay: 40,
          period_cancelled_earnings: 100,
          period_return_leg_earnings: 50,
          outstanding_earnings: 650,
          cash_payable: 650,
          period_confirmed_cash: 0,
        }),
        baseRow({
          rider_id: 'rider-b',
          rider_name: 'B',
          rider_phone: '2',
          period_deliveries: 20,
          period_base_pay: 800,
          period_return_pay: 140,
          period_peak_pay: 60,
          period_cancelled_earnings: 200,
          period_return_leg_earnings: 150,
          outstanding_earnings: 1350,
          cash_payable: 1350,
          period_confirmed_cash: 100,
        }),
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('base-pay-rider-a')).toHaveTextContent('₹400');
    expect(screen.getByTestId('return-pay-rider-a')).toHaveTextContent('₹60');
    expect(screen.getByTestId('peak-pay-rider-a')).toHaveTextContent('₹40');
    expect(screen.getByTestId('cancelled-rider-a')).toHaveTextContent('₹100');
    expect(screen.getByTestId('returns-rider-a')).toHaveTextContent('₹50');
    expect(screen.getByTestId('paid-rider-a')).toHaveTextContent('—');
    expect(screen.getByTestId('paid-rider-b')).toHaveTextContent('₹100');

    const tfoot = document.querySelector('tfoot');
    expect(tfoot).toBeTruthy();
    expect(within(tfoot!).getByText('Total')).toBeInTheDocument();
    expect(within(tfoot!).getByText('30')).toBeInTheDocument();
    expect(within(tfoot!).getByText('₹1,200')).toBeInTheDocument();
    expect(within(tfoot!).getAllByText('₹200')).toHaveLength(2);
    expect(within(tfoot!).getAllByText('₹100')).toHaveLength(2);
    expect(within(tfoot!).getByText('₹300')).toBeInTheDocument();
    expect(within(tfoot!).getAllByText('₹2,000')).toHaveLength(2);
    expect(screen.getByTestId('total-paid')).toHaveTextContent('₹100');
  });

  it('renders penalty, debt, and payable balances', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [
        baseRow({
          outstanding_earnings: 265,
          unapplied_penalties: 410,
          debt_outstanding: 145,
          cash_payable: 0,
          period_base_pay: 265,
        }),
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('outstanding-rider-1')).toHaveTextContent('₹265');
    expect(screen.getByTestId('penalty-rider-1')).toHaveTextContent('₹410');
    expect(screen.getByTestId('debt-rider-1')).toHaveTextContent('₹145');
    expect(screen.getByTestId('balance-rider-1')).toHaveTextContent('₹0');
  });

  it('shows held earnings and disables Settle when nothing is reservable', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [
        baseRow({ rider_id: 'held', rider_name: 'Held Rider', held_earnings: 250, can_reserve: false, cash_payable: 0, outstanding_earnings: 0 }),
        baseRow({ rider_id: 'ready', rider_name: 'Ready Rider', can_reserve: true }),
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('held-held')).toHaveTextContent('₹250 held for review');
    expect(screen.getByTestId('settle-held')).toBeDisabled();
    expect(screen.getByTestId('settle-ready')).not.toBeDisabled();
  });

  it('reserves a settlement with a confirm summary quoting earnings, penalties, debt and cash', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [
        baseRow({
          outstanding_earnings: 1500,
          unapplied_penalties: 200,
          debt_outstanding: 100,
          cash_payable: 1200,
        }),
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('settle-rider-1'));
    });

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('₹1,500 earnings'));
    const message = confirmSpy.mock.calls[0][0] as string;
    expect(message).toContain('₹200 penalties');
    expect(message).toContain('₹100 debt');
    expect(message).toContain('₹1,200');
    expect(mocks.reserveRiderSettlement).toHaveBeenCalledWith({
      riderId: 'rider-1',
      notes: undefined,
    });
    expect(mocks.getRiderSettlementOverview).toHaveBeenCalledTimes(2);
    confirmSpy.mockRestore();
  });

  it('does not reserve when the confirm dialog is cancelled', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    mocks.getRiderSettlementOverview.mockResolvedValue({ success: true, data: [baseRow()] });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('settle-rider-1'));
    });

    expect(mocks.reserveRiderSettlement).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('shows the error banner and keeps rows when reserve fails', async () => {
    mocks.reserveRiderSettlement.mockResolvedValue({ success: false, error: 'No payable activity' });
    mocks.getRiderSettlementOverview.mockResolvedValue({ success: true, data: [baseRow()] });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('settle-rider-1'));
    });

    expect(screen.getByTestId('payouts-error')).toHaveTextContent('No payable activity');
    expect(screen.getByText('Test Rider')).toBeInTheDocument();
  });

  it('shows a pending settlement with its cash and periods and confirms payment', async () => {
    const pending = pendingSnapshot({ cash_amount: 1200, periods: [{ week_start: '2026-06-08', week_end: '2026-06-14', amount: 500 }, { week_start: '2026-06-15', week_end: '2026-06-21', amount: 700 }] });
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ pending, pending_settlement_id: pending.id, pending_cash: 1200, cash_payable: 1200 })],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('pending-rider-1')).toHaveTextContent('Pending ₹1,200');
    expect(screen.getByTestId('pending-rider-1')).toHaveTextContent('2026-06-08 – 2026-06-14');
    expect(screen.getByTestId('pending-rider-1')).toHaveTextContent('2026-06-15 – 2026-06-21');
    expect(screen.getByTestId('balance-rider-1')).toHaveTextContent('₹1,200');
    expect(screen.queryByTestId('settle-rider-1')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-confirm-rider-1'));
    });

    expect(mocks.confirmRiderSettlement).toHaveBeenCalledWith({ settlementId: 'pending-1' });
    expect(mocks.getRiderSettlementOverview).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending settlement and refetches', async () => {
    const pending = pendingSnapshot();
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ pending, pending_settlement_id: pending.id })],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-cancel-rider-1'));
    });

    expect(mocks.cancelRiderSettlement).toHaveBeenCalledWith({ settlementId: 'pending-1' });
    expect(mocks.getRiderSettlementOverview).toHaveBeenCalledTimes(2);
  });

  it('surfaces errors from confirm and cancel', async () => {
    mocks.confirmRiderSettlement.mockResolvedValue({ success: false, error: 'Debt changed' });
    const pending = pendingSnapshot();
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ pending, pending_settlement_id: pending.id })],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-confirm-rider-1'));
    });

    expect(screen.getByTestId('payouts-error')).toHaveTextContent('Debt changed');
  });

  it('polls every 15 seconds while visible', async () => {
    vi.useFakeTimers();
    mocks.getRiderSettlementOverview.mockResolvedValue({ success: true, data: [] });

    await act(async () => { render(<RiderPayoutsPanel />); });
    expect(mocks.getRiderSettlementOverview).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(mocks.getRiderSettlementOverview).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('keeps the last good rows and shows the error when a refresh fails', async () => {
    vi.useFakeTimers();
    mocks.getRiderSettlementOverview.mockResolvedValueOnce({
      success: true,
      data: [baseRow()],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    expect(screen.getByText('Test Rider')).toBeInTheDocument();

    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: false,
      error: 'Could not load rider payouts',
    });
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });

    expect(screen.getByText('Test Rider')).toBeInTheDocument();
    expect(screen.getByTestId('payouts-error')).toHaveTextContent('Could not load rider payouts');
    vi.useRealTimers();
  });

  it('opens debt management with authoritative balance, reserved/ adjustable amounts, and movement history with running balance', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ debt_outstanding: 328, debt_reserved: 100, debt_adjustable: 228 })],
    });
    mocks.getRiderDebtHistory.mockResolvedValue({
      success: true,
      data: debtHistory({ debt_outstanding: 328, debt_reserved: 100, debt_adjustable: 228 }),
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    expect(screen.getByTestId('debt-adjustable-rider-1')).toHaveTextContent('₹228 adjustable');
    await act(async () => {
      fireEvent.click(screen.getByTestId('manage-debt-rider-1'));
    });

    expect(mocks.getRiderDebtHistory).toHaveBeenCalledWith({ riderId: 'rider-1' });
    const panel = screen.getByTestId('debt-panel');
    expect(within(panel).getByTestId('debt-balance')).toHaveTextContent('₹328.00');
    expect(within(panel).getByTestId('debt-reserved')).toHaveTextContent('₹100.00');
    expect(within(panel).getByTestId('debt-adjustable')).toHaveTextContent('₹228.00');
    expect(within(panel).getByTestId('debt-movement-waiver')).toHaveTextContent('Goodwill');
    expect(within(panel).getByTestId('debt-movement-waiver')).toHaveTextContent('Balance ₹0.00');
    expect(within(panel).getByTestId('debt-movement-repayment')).toHaveTextContent('Balance ₹100.00');
    expect(within(panel).getByTestId('debt-movement-settlement_earnings_deduction')).toHaveTextContent(
      'Balance ₹328.00',
    );
    expect(within(panel).getByTestId('debt-movement-settlement_earnings_deduction')).toHaveTextContent(
      'Confirmed settlement',
    );
  });

  it('records a repayment with a stable request id across retries and refreshes owner data', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ debt_outstanding: 328, debt_adjustable: 328 })],
    });
    mocks.recordDebtRepayment
      .mockResolvedValueOnce({ success: false, error: 'Temporary failure' })
      .mockResolvedValueOnce({ success: true, data: { id: 'm-new', duplicate: false } });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('manage-debt-rider-1'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('debt-action-repayment'));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId('debt-amount'), { target: { value: '100' } });
      fireEvent.change(screen.getByTestId('debt-note'), { target: { value: 'Cash received' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('debt-submit'));
    });

    expect(screen.getByTestId('debt-error')).toHaveTextContent('Temporary failure');
    const firstPayload = mocks.recordDebtRepayment.mock.calls[0][0];
    expect(firstPayload).toMatchObject({ riderId: 'rider-1', amount: '100', note: 'Cash received' });
    expect(firstPayload.requestId).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('debt-submit'));
    });
    expect(mocks.recordDebtRepayment).toHaveBeenCalledTimes(2);
    expect(mocks.recordDebtRepayment.mock.calls[1][0].requestId).toBe(firstPayload.requestId);
    expect(mocks.getRiderDebtHistory.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.getRiderSettlementOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByTestId('debt-form')).not.toBeInTheDocument();
  });

  it('requires a waiver reason and posts waivers with reason and reference', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ debt_outstanding: 228, debt_adjustable: 228 })],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('manage-debt-rider-1'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('debt-action-waiver'));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId('debt-amount'), { target: { value: '228' } });
      fireEvent.click(screen.getByTestId('debt-submit'));
    });
    expect(mocks.recordDebtWaiver).not.toHaveBeenCalled();
    expect(screen.getByTestId('debt-error')).toHaveTextContent('reason is required');

    await act(async () => {
      fireEvent.change(screen.getByTestId('debt-reason'), { target: { value: 'Owner goodwill' } });
      fireEvent.change(screen.getByTestId('debt-reference'), { target: { value: 'NOTE-7' } });
      fireEvent.click(screen.getByTestId('debt-submit'));
    });
    expect(mocks.recordDebtWaiver).toHaveBeenCalledWith(
      expect.objectContaining({
        riderId: 'rider-1',
        amount: '228',
        reason: 'Owner goodwill',
        reference: 'NOTE-7',
        requestId: expect.any(String),
      }),
    );
  });

  it('validates and submits a correction with reason and selected original entry reference', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ debt_outstanding: 228, debt_adjustable: 228 })],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('manage-debt-rider-1'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('debt-action-correction'));
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId('debt-amount'), { target: { value: '-40' } });
      fireEvent.click(screen.getByTestId('debt-submit'));
    });
    expect(mocks.recordDebtCorrection).not.toHaveBeenCalled();
    expect(screen.getByTestId('debt-error')).toHaveTextContent('reason is required');

    await act(async () => {
      fireEvent.change(screen.getByTestId('debt-reason'), { target: { value: 'Receipt was ₹60 not ₹100' } });
      fireEvent.click(screen.getByTestId('debt-submit'));
    });
    expect(mocks.recordDebtCorrection).not.toHaveBeenCalled();
    expect(screen.getByTestId('debt-error')).toHaveTextContent('Select an entry, penalty, or settlement');

    const select = screen.getByTestId('debt-reference-select') as HTMLSelectElement;
    expect(within(select).getByText(/Repayment ₹100\.00/)).toBeInTheDocument();
    expect(within(select).getByText(/Penalty · Late handback/)).toBeInTheDocument();
    expect(within(select).getByText(/Settlement confirmed/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.change(select, { target: { value: 'entry:m2' } });
      fireEvent.click(screen.getByTestId('debt-submit'));
    });

    expect(mocks.recordDebtCorrection).toHaveBeenCalledWith(
      expect.objectContaining({
        riderId: 'rider-1',
        amount: '-40',
        reason: 'Receipt was ₹60 not ₹100',
        referenceKind: 'entry',
        referenceId: 'm2',
        requestId: expect.any(String),
      }),
    );
    expect(screen.queryByTestId('debt-form')).not.toBeInTheDocument();
  });

  it('displays a correction distinctly with its running balance and link to the original entry', async () => {
    mocks.getRiderSettlementOverview.mockResolvedValue({
      success: true,
      data: [baseRow({ debt_outstanding: 60, debt_adjustable: 60 })],
    });
    mocks.getRiderDebtHistory.mockResolvedValue({
      success: true,
      data: debtHistory({
        balance: 60,
        debt_outstanding: 60,
        debt_adjustable: 60,
        total: 3,
        movements: [
          {
            id: 'm-corr',
            rider_id: 'rider-1',
            movement_type: 'correction',
            amount: -40,
            signed_amount: -40,
            debt_delta: -40,
            reason: 'Receipt was adjusted',
            reference: 'RCPT-1',
            reference_kind: 'entry',
            reference_id: 'm2',
            settlement_id: null,
            original_entry_id: 'm2',
            recorded_by_role: 'owner',
            recorded_at: '2026-12-31T11:00:00.000Z',
            client_request_id: null,
            balance_after: 60,
            running_balance: 60,
          },
          {
            id: 'm2',
            rider_id: 'rider-1',
            movement_type: 'repayment',
            amount: 100,
            signed_amount: -100,
            debt_delta: -100,
            reason: 'Cash received',
            reference: 'RCPT-1',
            reference_kind: null,
            reference_id: null,
            settlement_id: null,
            original_entry_id: null,
            recorded_by_role: 'owner',
            recorded_at: '2026-12-31T09:00:00.000Z',
            client_request_id: null,
            balance_after: 100,
            running_balance: 100,
          },
        ],
      }),
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('manage-debt-rider-1'));
    });

    const correction = screen.getByTestId('debt-movement-correction');
    expect(correction).toHaveAttribute('data-original-entry-id', 'm2');
    expect(correction).toHaveTextContent('Correction');
    expect(correction).toHaveTextContent('Receipt was adjusted');
    expect(correction).toHaveTextContent('Balance ₹60.00');
    expect(correction).toHaveTextContent('Corrects Repayment ₹100.00');
    expect(correction).toHaveTextContent('RCPT-1');
    expect(screen.getByTestId('debt-movement-repayment')).toHaveTextContent('Balance ₹100.00');
  });
});
