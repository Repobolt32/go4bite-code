import { render, screen, act, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import RiderPayoutsPanel from './RiderPayoutsPanel';
import type { OwnerSettlementRow, SettlementRequestSnapshot } from '@/lib/settlementLedger';

const mocks = vi.hoisted(() => ({
  getRiderSettlementOverview: vi.fn(),
  reserveRiderSettlement: vi.fn(),
  confirmRiderSettlement: vi.fn(),
  cancelRiderSettlement: vi.fn(),
}));

vi.mock('@/app/actions/settlementActions', () => ({
  getRiderSettlementOverview: mocks.getRiderSettlementOverview,
  reserveRiderSettlement: mocks.reserveRiderSettlement,
  confirmRiderSettlement: mocks.confirmRiderSettlement,
  cancelRiderSettlement: mocks.cancelRiderSettlement,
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

describe('RiderPayoutsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
});
