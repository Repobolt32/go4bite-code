import { render, screen, act, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import RiderPayoutsPanel from './RiderPayoutsPanel';

const mocks = vi.hoisted(() => ({
  getWeeklyRiderPayouts: vi.fn(),
  settleWeeklyPayout: vi.fn(),
  getCurrentWeekRange: vi.fn(),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  getWeeklyRiderPayouts: mocks.getWeeklyRiderPayouts,
}));

vi.mock('@/app/actions/settlementActions', () => ({
  settleWeeklyPayout: mocks.settleWeeklyPayout,
}));

vi.mock('@/lib/weekRange', () => ({
  getCurrentWeekRange: mocks.getCurrentWeekRange,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    Bike: () => null,
    Check: () => null,
    Clock: () => null,
    AlertCircle: () => null,
  };
});

describe('RiderPayoutsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCurrentWeekRange.mockReturnValue({ weekStart: '2026-06-15', weekEnd: '2026-06-21' });
    mocks.settleWeeklyPayout.mockResolvedValue({ success: true });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it('should show loading skeleton while fetching', () => {
    mocks.getWeeklyRiderPayouts.mockReturnValue(new Promise(() => {}));

    render(<RiderPayoutsPanel />);

    const loadingEls = document.querySelectorAll('.animate-pulse');
    expect(loadingEls.length).toBeGreaterThan(0);
  });

  it('should show empty state when payouts array is empty', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({ success: true, data: [] });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('No rider payouts this week')).toBeInTheDocument();
  });

  it('should show empty state when response has no success/data', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({ success: false, error: 'error' });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('No rider payouts this week')).toBeInTheDocument();
  });

  it('should show empty state when success but no data', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({ success: true });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('No rider payouts this week')).toBeInTheDocument();
  });

  it('should render payout rows for each rider', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'rider-1',
          riderName: 'Test Rider',
          riderPhone: '9876543210',
          weekDeliveries: 20,
          weekDeliveryFees: 1500,
          weekPickupPay: 200,
          weekBonus: 200,
          weekTotalDue: 1900,
        },
        {
          riderId: 'rider-2',
          riderName: 'Second Rider',
          riderPhone: '9876543211',
          weekDeliveries: 15,
          weekDeliveryFees: 1200,
          weekPickupPay: 150,
          weekBonus: 100,
          weekTotalDue: 1450,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('Rider Payouts (This Week)')).toBeInTheDocument();
    expect(screen.getByText('Test Rider')).toBeInTheDocument();
    expect(screen.getByText('Second Rider')).toBeInTheDocument();
    expect(screen.getByText('9876543210')).toBeInTheDocument();
    expect(screen.getByText('9876543211')).toBeInTheDocument();
  });

  it('should render all table headers without the dead Pickup and Bonus columns', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'rider-1',
          riderName: 'Header Rider',
          riderPhone: '9999999999',
          weekDeliveries: 1,
          weekDeliveryFees: 100,
          weekTotalDue: 100,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    const thead = document.querySelector('thead');
    expect(thead).toBeTruthy();
    expect(within(thead!).getByText('Rider')).toBeInTheDocument();
    expect(within(thead!).getByText('Orders')).toBeInTheDocument();
    expect(within(thead!).getByText('Base pay')).toBeInTheDocument();
    expect(within(thead!).getByText('Return pay')).toBeInTheDocument();
    expect(within(thead!).getByText('Peak pay')).toBeInTheDocument();
    expect(within(thead!).getByText('Cancelled')).toBeInTheDocument();
    expect(within(thead!).getByText('Returns')).toBeInTheDocument();
    expect(within(thead!).getByText('Penalty')).toBeInTheDocument();
    expect(within(thead!).getByText('Debt')).toBeInTheDocument();
    expect(within(thead!).getByText('Final payable')).toBeInTheDocument();
    expect(within(thead!).getByText('Cash paid')).toBeInTheDocument();
    expect(within(thead!).getByText('Action')).toBeInTheDocument();
    expect(within(thead!).queryByText('Pickup')).not.toBeInTheDocument();
    expect(within(thead!).queryByText('Bonus')).not.toBeInTheDocument();
  });

  it('should calculate correct totals row across Base pay, Return pay, Peak pay, and Final payable', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'rider-1',
          riderName: 'A',
          riderPhone: '1',
          weekDeliveries: 10,
          weekDeliveryFees: 500,
          deliveredEarnings: 500,
          deliveredBasePay: 400,
          deliveredReturnPay: 60,
          deliveredPeakPay: 40,
          cancelledLegEarnings: 100,
          returnLegEarnings: 50,
          weekTotalDue: 650,
          penaltyTotal: 0,
          balance: 650,
        },
        {
          riderId: 'rider-2',
          riderName: 'B',
          riderPhone: '2',
          weekDeliveries: 20,
          weekDeliveryFees: 1000,
          deliveredEarnings: 1000,
          deliveredBasePay: 800,
          deliveredReturnPay: 140,
          deliveredPeakPay: 60,
          cancelledLegEarnings: 200,
          returnLegEarnings: 150,
          weekTotalDue: 1350,
          penaltyTotal: 0,
          balance: 1350,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    const tfoot = document.querySelector('tfoot');
    expect(tfoot).toBeTruthy();
    expect(within(tfoot!).getByText('Total')).toBeInTheDocument();
    expect(within(tfoot!).getByText('30')).toBeInTheDocument();
    expect(within(tfoot!).getByText('₹1,200')).toBeInTheDocument();
    expect(within(tfoot!).getAllByText('₹200').length).toBeGreaterThanOrEqual(2);
    expect(within(tfoot!).getByText('₹100')).toBeInTheDocument();
    expect(within(tfoot!).getByText('₹300')).toBeInTheDocument();
    expect(within(tfoot!).getByText('₹2,000')).toBeInTheDocument();
  });

  it('should render zero earnings components as ₹0', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'rider-1',
          riderName: 'Zero Components Rider',
          riderPhone: '9999999999',
          weekDeliveries: 3,
          weekDeliveryFees: 200,
          deliveredEarnings: 200,
          cancelledLegEarnings: 0,
          returnLegEarnings: 0,
          weekTotalDue: 200,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('Zero Components Rider')).toBeInTheDocument();
    expect(screen.getByTestId('cancelled-rider-1')).toHaveTextContent('₹0');
    expect(screen.getByTestId('returns-rider-1')).toHaveTextContent('₹0');
  });

  it('should handle single rider with all earnings components', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'sol-rider',
          riderName: 'Solo Rider',
          riderPhone: '1111111111',
          weekDeliveries: 42,
          weekDeliveryFees: 3500,
          deliveredEarnings: 3500,
          cancelledLegEarnings: 400,
          returnLegEarnings: 200,
          weekTotalDue: 4100,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('Solo Rider')).toBeInTheDocument();
    expect(screen.getAllByText('42').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('base-pay-sol-rider')).toHaveTextContent('₹3,500');
    expect(screen.getByTestId('cancelled-sol-rider')).toHaveTextContent('₹400');
    expect(screen.getByTestId('returns-sol-rider')).toHaveTextContent('₹200');
    expect(screen.getAllByText('₹4,100').length).toBeGreaterThanOrEqual(1);
  });

  it('should handle response that is not in wrapper format (direct array)', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue([
      {
        riderId: 'rider-1',
        riderName: 'Direct Array Rider',
        riderPhone: '9999999998',
        weekDeliveries: 5,
        weekDeliveryFees: 400,
        weekPickupPay: 50,
        weekBonus: 50,
        weekTotalDue: 500,
      },
    ]);

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByText('No rider payouts this week')).toBeInTheDocument();
  });

  it('confirm quotes remaining, not cumulative (F6)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'r1',
          riderName: 'Rider One',
          riderPhone: '1111111111',
          weekDeliveries: 5,
          weekDeliveryFees: 900,
          weekPickupPay: 100,
          weekBonus: 100,
          weekTotalDue: 1100,
          settledAmount: 1000,
          isSettled: false,
          remainingDue: 100,
          balance: 100,
          hasPayableActivity: true,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    const settleBtn = screen.getByRole('button', { name: /settle/i });
    await act(async () => {
      settleBtn.click();
    });

    expect(confirmSpy).toHaveBeenCalledWith(
      expect.stringMatching(/remaining.*(100|Rs 100|₹\s*100)/i)
    );
    // Ensure it does NOT quote cumulative total as the amount to settle (must contain remaining)
    const confirmMsg = confirmSpy.mock.calls[0][0] as string;
    expect(confirmMsg).not.toMatch(/Settle Rider One for ₹1,100\?/);
    confirmSpy.mockRestore();
  });

  it('shows pending penalty and balance columns before settlement', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'rider-1', riderName: 'Rider One', riderPhone: '1',
        weekDeliveries: 5, weekDeliveryFees: 265,
        weekTotalDue: -145, penaltyTotal: 410, unappliedPenaltyTotal: 410,
        settledAmount: 0, settledAt: null,
        balance: -214, isSettled: false, hasSettlement: false,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });

    expect(screen.getByText('Penalty')).toBeInTheDocument();
    expect(screen.getByText('Final payable')).toBeInTheDocument();
    expect(screen.getByTestId('penalty-rider-1')).toHaveTextContent('₹410');
    expect(screen.getByTestId('balance-rider-1')).toHaveTextContent('-₹214');
  });

  it('refetches immediately after a successful settle', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'rider-1', riderName: 'Rider One', riderPhone: '1',
        weekDeliveries: 5, weekDeliveryFees: 265, weekPickupPay: 0, weekBonus: 0,
        weekTotalDue: 265, penaltyTotal: 0, settledAmount: 0, settledAt: null,
        balance: 265, isSettled: false, hasPayableActivity: true,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });
    expect(mocks.getWeeklyRiderPayouts).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByText('Settle'));
    });

    expect(mocks.settleWeeklyPayout).toHaveBeenCalledTimes(1);
    expect(mocks.getWeeklyRiderPayouts).toHaveBeenCalledTimes(2);
  });

  it('polls every 15 seconds while visible', async () => {
    vi.useFakeTimers();
    mocks.getWeeklyRiderPayouts.mockResolvedValue({ success: true, data: [] });

    await act(async () => { render(<RiderPayoutsPanel />); });
    expect(mocks.getWeeklyRiderPayouts).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(mocks.getWeeklyRiderPayouts).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('shows the error banner on load failure instead of fake empty data', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: false,
      error: 'Could not load rider payouts',
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    expect(screen.getByTestId('payouts-error')).toHaveTextContent('Could not load rider payouts');
  });

  it('keeps the last good rows and shows the error when a refresh fails', async () => {
    vi.useFakeTimers();
    mocks.getWeeklyRiderPayouts.mockResolvedValueOnce({
      success: true,
      data: [{
        riderId: 'rider-1', riderName: 'Rider One', riderPhone: '1',
        weekDeliveries: 1, weekDeliveryFees: 100, weekPickupPay: 0, weekBonus: 0,
        weekTotalDue: 100, penaltyTotal: 0, settledAmount: 0, balance: 100,
        isSettled: false, hasPayableActivity: true,
      }],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });
    expect(screen.getByText('Rider One')).toBeInTheDocument();

    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: false,
      error: 'Could not load rider payouts',
    });
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });

    expect(screen.getByText('Rider One')).toBeInTheDocument();
    expect(screen.getByTestId('payouts-error')).toHaveTextContent('Could not load rider payouts');
    vi.useRealTimers();
  });

  it('enables Settle for penalty-only and owed weeks with unapplied penalties', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'penalty-only', riderName: 'Penalty Only', riderPhone: '1',
          weekDeliveries: 0, weekDeliveryFees: 0, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: -410, penaltyTotal: 410, unappliedPenaltyTotal: 410,
          outstandingPenaltyDebt: 0, settledAmount: 0, cashPaid: 0, hasSettlement: false,
          balance: 0, isSettled: false, hasPayableActivity: true,
        },
        {
          riderId: 'owed', riderName: 'Owed Rider', riderPhone: '2',
          weekDeliveries: 1, weekDeliveryFees: 265, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: -145, penaltyTotal: 410, unappliedPenaltyTotal: 410,
          outstandingPenaltyDebt: 0, settledAmount: 0, cashPaid: 0, hasSettlement: false,
          balance: -145, isSettled: false, hasPayableActivity: true,
        },
        {
          riderId: 'no-activity', riderName: 'No Activity', riderPhone: '3',
          weekDeliveries: 0, weekDeliveryFees: 0, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 0, penaltyTotal: 0, unappliedPenaltyTotal: 0,
          outstandingPenaltyDebt: 145, settledAmount: 0, cashPaid: 0, hasSettlement: false,
          balance: 0, isSettled: false, hasPayableActivity: false,
        },
      ],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });

    const buttons = screen.getAllByRole('button', { name: /settle/i });
    // Zero balance + unapplied penalties: still settleable (penalty-only week).
    expect(buttons[0]).not.toBeDisabled();
    // Negative balance + unapplied penalties: still settleable (owed week).
    expect(buttons[1]).not.toBeDisabled();
    // No payable activity still blocks Settle.
    expect(buttons[2]).toBeDisabled();
  });

  it('settles a penalty-only week at zero balance and sends the rider/week payload', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'penalty-only', riderName: 'Penalty Only', riderPhone: '1',
        weekDeliveries: 0, weekDeliveryFees: 0, weekPickupPay: 0, weekBonus: 0,
        weekTotalDue: -410, penaltyTotal: 410, unappliedPenaltyTotal: 410,
        outstandingPenaltyDebt: 0, settledAmount: 0, cashPaid: 0, hasSettlement: false,
        balance: 0, isSettled: false, hasPayableActivity: true,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });
    await act(async () => { fireEvent.click(screen.getByText('Settle')); });

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringMatching(/₹410 in penalties/i));
    expect(mocks.settleWeeklyPayout).toHaveBeenCalledWith({
      riderId: 'penalty-only',
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
      notes: undefined,
    });
    confirmSpy.mockRestore();
  });

  // settle_rider_week_with_penalties pays max(0, gross - carried debt - all
  // unapplied penalties). A positive week balance must not be quoted as cash
  // when rider-wide unapplied penalties zero it out (issue #14).
  it('does not claim cash is due when unapplied penalties exceed the week balance', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'rider-mixed', riderName: 'Mixed Rider', riderPhone: '1',
        weekDeliveries: 3, weekDeliveryFees: 168, weekPickupPay: 0, weekBonus: 0,
        weekTotalDue: 168, grossEarnings: 168, penaltyTotal: 0,
        unappliedPenaltyTotal: 1223, outstandingPenaltyDebt: 0,
        settledAmount: 0, cashPaid: 0, hasSettlement: false,
        balance: 168, isSettled: false, hasPayableActivity: true,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });
    await act(async () => { fireEvent.click(screen.getByText('Settle')); });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const message = confirmSpy.mock.calls[0][0] as string;
    expect(message).toMatch(/₹1,?223/);
    expect(message).toMatch(/no cash|₹0\b|nothing/i);
    // The table must agree with the engine: 168 - 1223 => 0 cash, debt carried.
    expect(screen.getByTestId('balance-rider-mixed')).toHaveTextContent('₹0');
    confirmSpy.mockRestore();
  });

  it('shows carried debt applied by the settlement and cash paid as separate values', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'owed-settled', riderName: 'Owed Settled', riderPhone: '1',
          weekDeliveries: 1, weekDeliveryFees: 265, deliveredEarnings: 265,
          weekTotalDue: -145, penaltyTotal: 410, penaltiesApplied: 410, debtAbsorbed: -145,
          unappliedPenaltyTotal: 0, outstandingPenaltyDebt: 145, settledAmount: 0,
          cashPaid: 0, hasSettlement: true, balance: 0, isSettled: true,
          hasPayableActivity: true,
        },
        {
          riderId: 'paid', riderName: 'Paid Rider', riderPhone: '2',
          weekDeliveries: 2, weekDeliveryFees: 300, deliveredEarnings: 300,
          weekTotalDue: 300, penaltyTotal: 0, penaltiesApplied: 0, debtAbsorbed: 0,
          unappliedPenaltyTotal: 0, outstandingPenaltyDebt: 0, settledAmount: 100,
          cashPaid: 100, hasSettlement: true, balance: 0, isSettled: true,
          hasPayableActivity: true,
        },
      ],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });

    // Shortfall week: earnings could not absorb the penalty, so ₹145 of debt
    // was created and shown as the negative debt adjustment.
    expect(screen.getByTestId('penalty-owed-settled')).toHaveTextContent('₹410');
    expect(screen.getByTestId('debt-owed-settled')).toHaveTextContent('-₹145');
    expect(screen.getByTestId('paid-owed-settled')).toHaveTextContent('₹0');
    expect(screen.getByTestId('balance-owed-settled')).toHaveTextContent('₹0');
    expect(screen.getByTestId('debt-paid')).toHaveTextContent('₹0');
    expect(screen.getByTestId('paid-paid')).toHaveTextContent('₹100');
    expect(screen.getByTestId('total-debt')).toHaveTextContent('-₹145');
    expect(screen.getByTestId('total-paid')).toHaveTextContent('₹100');
  });

  it('reconciles a settled row: earnings components − penalties applied − debt absorbed = cash paid', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'settled-reconciled', riderName: 'Reconciled Rider', riderPhone: '1',
        weekDeliveries: 3,
        weekDeliveryFees: 92, deliveredEarnings: 92,
        cancelledLegEarnings: 300, returnLegEarnings: 50,
        grossEarnings: 442, weekTotalDue: 442,
        penaltyTotal: 0, penaltiesApplied: 0, debtAbsorbed: 0,
        unappliedPenaltyTotal: 0, outstandingPenaltyDebt: 0,
        settledAmount: 442, cashPaid: 442, hasSettlement: true,
        balance: 0, isSettled: true, hasPayableActivity: true,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });

    expect(screen.getByTestId('base-pay-settled-reconciled')).toHaveTextContent('₹92');
    expect(screen.getByTestId('cancelled-settled-reconciled')).toHaveTextContent('₹300');
    expect(screen.getByTestId('returns-settled-reconciled')).toHaveTextContent('₹50');
    expect(screen.getByTestId('penalty-settled-reconciled')).toHaveTextContent('₹0');
    expect(screen.getByTestId('debt-settled-reconciled')).toHaveTextContent('₹0');
    expect(screen.getByTestId('balance-settled-reconciled')).toHaveTextContent('₹0');
    expect(screen.getByTestId('paid-settled-reconciled')).toHaveTextContent('₹442');
  });

  it('shows a penalty confirmed in an earlier week but applied in this settlement', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'older-penalty', riderName: 'Older Penalty Rider', riderPhone: '1',
        weekDeliveries: 3,
        weekDeliveryFees: 92, deliveredEarnings: 92,
        cancelledLegEarnings: 300, returnLegEarnings: 50,
        grossEarnings: 442, weekTotalDue: 442,
        // No return was confirmed this week, but the settlement applied ₹50.
        penaltyTotal: 0, penaltiesApplied: 50, debtAbsorbed: 0,
        unappliedPenaltyTotal: 0, outstandingPenaltyDebt: 0,
        settledAmount: 392, cashPaid: 392, hasSettlement: true,
        balance: 0, isSettled: true, hasPayableActivity: true,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });

    expect(screen.getByTestId('penalty-older-penalty')).toHaveTextContent('₹50');
    expect(screen.getByTestId('debt-older-penalty')).toHaveTextContent('₹0');
    expect(screen.getByTestId('balance-older-penalty')).toHaveTextContent('₹0');
    expect(screen.getByTestId('paid-older-penalty')).toHaveTextContent('₹392');
  });

  it('shows carried debt absorbed by the settlement', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [{
        riderId: 'debt-absorbed', riderName: 'Debt Absorbed Rider', riderPhone: '1',
        weekDeliveries: 5,
        weekDeliveryFees: 500, deliveredEarnings: 500,
        cancelledLegEarnings: 0, returnLegEarnings: 0,
        grossEarnings: 500, weekTotalDue: 500,
        penaltyTotal: 0, penaltiesApplied: 0, debtAbsorbed: 60,
        unappliedPenaltyTotal: 0, outstandingPenaltyDebt: 0,
        settledAmount: 440, cashPaid: 440, hasSettlement: true,
        balance: 0, isSettled: true, hasPayableActivity: true,
      }],
    });

    await act(async () => { render(<RiderPayoutsPanel />); });

    expect(screen.getByTestId('base-pay-debt-absorbed')).toHaveTextContent('₹500');
    expect(screen.getByTestId('penalty-debt-absorbed')).toHaveTextContent('₹0');
    expect(screen.getByTestId('debt-debt-absorbed')).toHaveTextContent('₹60');
    expect(screen.getByTestId('balance-debt-absorbed')).toHaveTextContent('₹0');
    expect(screen.getByTestId('paid-debt-absorbed')).toHaveTextContent('₹440');
    expect(500 - 0 - 60).toBe(440);
  });

  it('enables Settle by payable activity, not balance or delivery count', async () => {
    mocks.getWeeklyRiderPayouts.mockResolvedValue({
      success: true,
      data: [
        {
          riderId: 'rider-zero', riderName: 'Zero Rider', riderPhone: '1',
          weekDeliveries: 1, weekDeliveryFees: 50, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 50, penaltyTotal: 0, settledAmount: 50, balance: 0,
          isSettled: true, hasPayableActivity: true,
        },
        {
          riderId: 'rider-negative', riderName: 'Negative Rider', riderPhone: '2',
          weekDeliveries: 1, weekDeliveryFees: 50, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 50, penaltyTotal: 100, settledAmount: 0, balance: -50,
          isSettled: false, hasPayableActivity: true,
        },
        {
          riderId: 'rider-positive', riderName: 'Positive Rider', riderPhone: '4',
          weekDeliveries: 1, weekDeliveryFees: 100, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 100, penaltyTotal: 0, settledAmount: 0, balance: 100,
          isSettled: false, hasPayableActivity: true,
        },
        {
          riderId: 'rider-cent-boundary', riderName: 'Cent Boundary Rider', riderPhone: '3',
          weekDeliveries: 1, weekDeliveryFees: 50, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 50.01, penaltyTotal: 0, settledAmount: 50, balance: 0.01,
          isSettled: false, hasPayableActivity: true,
        },
        {
          riderId: 'rider-cancelled-only', riderName: 'Cancelled Only Rider', riderPhone: '5',
          weekDeliveries: 0, weekDeliveryFees: 0, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 49, penaltyTotal: 0, settledAmount: 0, balance: 49,
          isSettled: false, hasPayableActivity: true,
        },
        {
          riderId: 'rider-penalty-only', riderName: 'Penalty Only Rider', riderPhone: '6',
          weekDeliveries: 0, weekDeliveryFees: 0, weekPickupPay: 0, weekBonus: 0,
          weekTotalDue: 100, penaltyTotal: 0, settledAmount: 0, balance: 100,
          isSettled: false, hasPayableActivity: false,
        },
      ],
    });

    await act(async () => {
      render(<RiderPayoutsPanel />);
    });

    // The settled row shows a badge instead of a button.
    expect(screen.getByText('Settled')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: /settle/i });
    expect(buttons).toHaveLength(5);
    // A negative balance no longer blocks settlement.
    expect(buttons[0]).not.toBeDisabled();
    expect(buttons[1]).not.toBeDisabled();
    // A sub-rupee remainder is still settleable.
    expect(buttons[2]).not.toBeDisabled();
    // Zero deliveries is valid when cancelled/return legs are payable.
    expect(buttons[3]).not.toBeDisabled();
    // No payable activity blocks Settle even with a positive balance.
    expect(buttons[4]).toBeDisabled();
  });
});