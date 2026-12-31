import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import SettlementHistory from './SettlementHistory';

const mocks = vi.hoisted(() => ({
  getSettlementHistory: vi.fn(),
}));

vi.mock('@/app/actions/settlementActions', () => ({
  getSettlementHistory: mocks.getSettlementHistory,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    History: () => null,
    Search: () => null,
    Inbox: () => null,
  };
});

describe('SettlementHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not render the dead Bonus column', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [{
        id: 's0',
        rider_id: 'r1',
        week_start: '2025-12-29',
        week_end: '2026-01-04',
        total_deliveries: 1,
        total_earnings: 100,
        total_bonus: 0,
        total_amount: 100,
        settled_at: '2026-01-04T10:00:00.000Z',
        notes: null,
        riders: { name: 'Rider Zero', phone: '1' },
        cash_paid: 100,
        penalties_applied: 0,
        debt_carried: 0,
      }],
    });

    render(<SettlementHistory />);

    expect(await screen.findByTestId('settlement-paid-s0')).toHaveTextContent('₹100');
    expect(screen.queryByText('Bonus')).not.toBeInTheDocument();
  });

  it('shows cash paid and carried debt as separate values', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [{
        id: 's1',
        rider_id: 'r1',
        week_start: '2026-01-05',
        week_end: '2026-01-11',
        total_deliveries: 1,
        total_earnings: 265,
        total_bonus: 0,
        total_amount: 0,
        settled_at: '2026-01-11T10:00:00.000Z',
        notes: null,
        riders: { name: 'Rider One', phone: '1' },
        cash_paid: 0,
        penalties_applied: 410,
        debt_carried: 145,
      }],
    });

    render(<SettlementHistory />);

    expect(await screen.findByTestId('settlement-penalties-s1')).toHaveTextContent('₹410');
    expect(screen.getByTestId('settlement-paid-s1')).toHaveTextContent('₹0');
    expect(screen.getByTestId('settlement-debt-s1')).toHaveTextContent('₹145');
  });

  it('shows the carried debt being absorbed by a later week', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [{
        id: 's2',
        rider_id: 'r1',
        week_start: '2026-01-12',
        week_end: '2026-01-18',
        total_deliveries: 2,
        total_earnings: 200,
        total_bonus: 0,
        total_amount: 55,
        settled_at: '2026-01-18T10:00:00.000Z',
        notes: null,
        riders: { name: 'Rider One', phone: '1' },
        cash_paid: 55,
        penalties_applied: 0,
        debt_carried: 0,
      }],
    });

    render(<SettlementHistory />);

    expect(await screen.findByTestId('settlement-paid-s2')).toHaveTextContent('₹55');
    expect(screen.getByTestId('settlement-debt-s2')).toHaveTextContent('₹0');
  });

  it('marks mirrored legacy settlements as recorded history and leaves live entries unmarked', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'live-1',
          rider_id: 'r1',
          week_start: '2026-01-26',
          week_end: '2026-02-01',
          total_deliveries: 1,
          total_earnings: 80,
          total_bonus: 0,
          total_amount: 80,
          settled_at: '2026-02-01T10:00:00.000Z',
          notes: null,
          riders: { name: 'Rider One', phone: '1' },
          cash_paid: 80,
          penalties_applied: 0,
          debt_carried: 0,
          origin: 'live',
        },
        {
          id: 'legacy-1',
          rider_id: 'r1',
          week_start: '2026-01-05',
          week_end: '2026-01-11',
          total_deliveries: 2,
          total_earnings: 400,
          total_bonus: 0,
          total_amount: 400,
          settled_at: '2026-01-11T10:00:00.000Z',
          notes: null,
          riders: { name: 'Rider One', phone: '1' },
          cash_paid: 400,
          penalties_applied: 0,
          debt_carried: 0,
          origin: 'legacy_cutover',
        },
      ],
    });

    render(<SettlementHistory />);

    expect(await screen.findByTestId('settlement-legacy-legacy-1')).toHaveTextContent('Legacy record');
    expect(screen.queryByTestId('settlement-legacy-live-1')).not.toBeInTheDocument();
  });

  it('shows every IST period covered by a multi-week ledger settlement', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [{
        id: 'multi-1',
        rider_id: 'r1',
        week_start: '2026-01-05',
        week_end: '2026-01-18',
        total_deliveries: 2,
        total_earnings: 175,
        total_bonus: 0,
        total_amount: 155,
        settled_at: '2026-01-18T10:00:00.000Z',
        notes: null,
        riders: { name: 'Rider One', phone: '1' },
        cash_paid: 155,
        penalties_applied: 20,
        debt_carried: 0,
        origin: 'live',
        periods: [
          { week_start: '2026-01-05', week_end: '2026-01-11', amount: 100 },
          { week_start: '2026-01-12', week_end: '2026-01-18', amount: 75 },
        ],
      }],
    });

    render(<SettlementHistory />);

    const periods = await screen.findByTestId('settlement-periods-multi-1');
    expect(periods).toHaveTextContent(/5 Jan.*11 Jan/);
    expect(periods).toHaveTextContent(/12 Jan.*18 Jan/);
  });

  it('leaves unknown historical component breakdowns unknown instead of zero', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [{
        id: 's-unknown',
        rider_id: 'r1',
        week_start: '2026-01-26',
        week_end: '2026-02-01',
        total_deliveries: 1,
        total_earnings: 100,
        total_bonus: 0,
        total_amount: 100,
        delivered_base_pay: null,
        delivered_return_pay: null,
        delivered_peak_pay: null,
        settled_at: '2026-02-01T10:00:00.000Z',
        notes: null,
        riders: { name: 'Rider Unknown', phone: '1' },
        cash_paid: 100,
        penalties_applied: 0,
        debt_carried: 0,
      }],
    });

    render(<SettlementHistory />);

    expect(await screen.findByTestId('settlement-base-pay-s-unknown')).toHaveTextContent('—');
    expect(screen.getByTestId('settlement-return-pay-s-unknown')).toHaveTextContent('—');
    expect(screen.getByTestId('settlement-peak-pay-s-unknown')).toHaveTextContent('—');
    expect(screen.getByTestId('settlement-paid-s-unknown')).toHaveTextContent('₹100');
  });

  it('displays snapshotted Base pay, Return pay, and Peak pay columns alongside existing columns', async () => {
    mocks.getSettlementHistory.mockResolvedValue({
      success: true,
      data: [{
        id: 's3',
        rider_id: 'r1',
        week_start: '2026-01-19',
        week_end: '2026-01-25',
        total_deliveries: 3,
        total_earnings: 185,
        total_bonus: 0,
        total_amount: 185,
        delivered_base_pay: 120,
        delivered_return_pay: 35,
        delivered_peak_pay: 30,
        settled_at: '2026-01-25T10:00:00.000Z',
        notes: null,
        riders: { name: 'Rider One', phone: '1' },
        cash_paid: 185,
        penalties_applied: 0,
        debt_carried: 0,
      }],
    });

    render(<SettlementHistory />);

    expect(await screen.findByTestId('settlement-base-pay-s3')).toHaveTextContent('₹120');
    expect(screen.getByTestId('settlement-return-pay-s3')).toHaveTextContent('₹35');
    expect(screen.getByTestId('settlement-peak-pay-s3')).toHaveTextContent('₹30');
    expect(screen.getByTestId('settlement-paid-s3')).toHaveTextContent('₹185');
    expect(screen.getByText('Base pay')).toBeInTheDocument();
    expect(screen.getByText('Return pay')).toBeInTheDocument();
    expect(screen.getByText('Peak pay')).toBeInTheDocument();
    expect(screen.getByText('Earnings')).toBeInTheDocument();
    expect(screen.getByText('Penalties')).toBeInTheDocument();
    expect(screen.getByText('Cash Paid')).toBeInTheDocument();
    expect(screen.getByText('Debt Carried')).toBeInTheDocument();
  });
});
