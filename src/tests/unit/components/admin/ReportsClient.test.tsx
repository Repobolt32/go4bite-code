import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import ReportsClient from '@/components/admin/ReportsClient';
import AdminReportsPage from '@/app/admin/reports/page';
import * as reportActions from '@/app/actions/reportActions';

vi.mock('@/app/actions/reportActions', () => ({
  getDailyReport: vi.fn(),
}));

const multiDayReport: reportActions.DailyReport = {
  range: {
    start: '2026-12-10',
    end: '2026-12-12',
  },
  totals: {
    totalOrders: 15,
    totalRevenue: 4200,
    ordersByStatus: {
      delivered: 11,
      confirmed: 2,
      cancelled: 2,
    },
  },
  days: [
    {
      date: '2026-12-10',
      orderCount: 5,
      revenue: 1500,
      riderPayout: 200,
      netMargin: 1350,
    },
    {
      date: '2026-12-11',
      orderCount: 0,
      revenue: 0,
      riderPayout: 0,
      netMargin: 0,
    },
    {
      date: '2026-12-12',
      orderCount: 10,
      revenue: 2700,
      riderPayout: 400,
      netMargin: 2450,
    },
  ],
};

const singleDayReport: reportActions.DailyReport = {
  range: {
    start: '2026-11-06',
    end: '2026-11-06',
  },
  totals: {
    totalOrders: 42,
    totalRevenue: 8500,
    ordersByStatus: {
      delivered: 38,
      cancelled: 4,
    },
  },
  days: [
    {
      date: '2026-11-06',
      orderCount: 42,
      revenue: 8500,
      riderPayout: 1200,
      netMargin: 7300,
    },
  ],
};

describe('ReportsClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders range-framed cards, status summary, and daily table immediately without calling getDailyReport when initialData is provided', () => {
    render(<ReportsClient initialData={multiDayReport} />);

    expect(reportActions.getDailyReport).toHaveBeenCalledTimes(0);

    // Headings and subtext reference the selected range instead of fixed "Today" / "Last 7 Days"
    expect(screen.queryByText(/Last 7 Days/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Total today/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Today \(excl\. cancelled\)/i)).not.toBeInTheDocument();

    expect(screen.getByText(/Orders by Status — 10 Dec 2026 – 12 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByText(/Daily Breakdown — 10 Dec 2026 – 12 Dec 2026/)).toBeInTheDocument();

    // Summary cards reflect range totals
    expect(screen.getByText('₹4,200')).toBeInTheDocument();
    expect(screen.getByText('15')).toBeInTheDocument();
    expect(screen.getByText('11')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();

    // Status badges reflect range counts
    expect(screen.getByText('delivered: 11')).toBeInTheDocument();
    expect(screen.getByText('confirmed: 2')).toBeInTheDocument();
    expect(screen.getByText('cancelled: 2')).toBeInTheDocument();

    // Daily table shows all 3 days including zero-filled middle day
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row');
    // 1 header row + 3 day rows
    expect(rows).toHaveLength(4);
    expect(within(table).getByText('Thu, 10 Dec')).toBeInTheDocument();
    expect(within(table).getByText('Fri, 11 Dec')).toBeInTheDocument();
    expect(within(table).getByText('Sat, 12 Dec')).toBeInTheDocument();
    expect(within(table).getByText('₹1,500')).toBeInTheDocument();
    expect(within(table).getByText('₹2,700')).toBeInTheDocument();
  });

  it('renders single-day range with single date heading and one table row', () => {
    render(<ReportsClient initialData={singleDayReport} />);

    expect(screen.getByText(/Daily Breakdown — 6 Nov 2026/)).toBeInTheDocument();
    expect(screen.getByText('Fri, 6 Nov')).toBeInTheDocument();
    expect(screen.getAllByText('42').length).toBeGreaterThanOrEqual(1);
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
  });

  it('calls getDailyReport exactly once when initialData is not provided', async () => {
    vi.mocked(reportActions.getDailyReport).mockResolvedValue({
      success: true,
      data: singleDayReport,
    });

    render(<ReportsClient />);

    expect(reportActions.getDailyReport).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Fri, 6 Nov')).toBeInTheDocument();
    expect(screen.getAllByText('42').length).toBeGreaterThanOrEqual(1);
  });

  it('renders error banner when error prop is provided and skips client fetch', () => {
    render(<ReportsClient error="Session expired" />);
    expect(reportActions.getDailyReport).toHaveBeenCalledTimes(0);
    expect(screen.getByText('Could not load reports')).toBeInTheDocument();
    expect(screen.getByText('Session expired')).toBeInTheDocument();
  });

  it('renders error banner when client fetch fails', async () => {
    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: false,
      error: 'Database unavailable',
    });

    render(<ReportsClient />);
    expect(await screen.findByText('Could not load reports')).toBeInTheDocument();
    expect(screen.getByText('Database unavailable')).toBeInTheDocument();
  });

  it('AdminReportsPage default view renders 7-day range including today across cards, status summary, and table', async () => {
    const defaultSevenDayReport: reportActions.DailyReport = {
      range: { start: '2026-12-12', end: '2026-12-18' },
      totals: {
        totalOrders: 9,
        totalRevenue: 2100,
        ordersByStatus: { delivered: 7, cancelled: 2 },
      },
      days: [
        { date: '2026-12-12', orderCount: 1, revenue: 300, riderPayout: 40, netMargin: 280 },
        { date: '2026-12-13', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-14', orderCount: 2, revenue: 500, riderPayout: 60, netMargin: 480 },
        { date: '2026-12-15', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-16', orderCount: 1, revenue: 200, riderPayout: 30, netMargin: 190 },
        { date: '2026-12-17', orderCount: 2, revenue: 400, riderPayout: 50, netMargin: 370 },
        { date: '2026-12-18', orderCount: 3, revenue: 700, riderPayout: 90, netMargin: 650 },
      ],
    };
    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: true,
      data: defaultSevenDayReport,
    });

    const ui = await AdminReportsPage();
    render(ui);

    expect(reportActions.getDailyReport).toHaveBeenCalledWith(undefined);
    expect(screen.getByText(/Daily Breakdown — 12 Dec 2026 – 18 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByText(/Orders by Status — 12 Dec 2026 – 18 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByText('₹2,100')).toBeInTheDocument();
    expect(screen.getByText('9')).toBeInTheDocument();
    expect(screen.getByText('delivered: 7')).toBeInTheDocument();
    expect(screen.getByText('cancelled: 2')).toBeInTheDocument();

    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(8);
    expect(within(table).getByText('Fri, 18 Dec')).toBeInTheDocument();
    expect(within(table).getByText('₹90')).toBeInTheDocument();
  });

  it('AdminReportsPage passes start and end searchParams to getDailyReport', async () => {
    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: true,
      data: multiDayReport,
    });

    const ui = await AdminReportsPage({
      searchParams: Promise.resolve({ start: '2026-12-10', end: '2026-12-12' }),
    });
    render(ui);

    expect(reportActions.getDailyReport).toHaveBeenCalledWith({
      start: '2026-12-10',
      end: '2026-12-12',
    });
    expect(screen.getByText(/Daily Breakdown — 10 Dec 2026 – 12 Dec 2026/)).toBeInTheDocument();
  });
});
