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
