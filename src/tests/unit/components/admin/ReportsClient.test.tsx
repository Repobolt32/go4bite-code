import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ReportsClient from '@/components/admin/ReportsClient';
import AdminReportsPage from '@/app/admin/reports/page';
import * as reportActions from '@/app/actions/reportActions';

const navMocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/admin/reports',
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navMocks.push }),
  usePathname: () => navMocks.pathname,
  useSearchParams: () => navMocks.searchParams,
}));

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
    navMocks.push.mockReset();
    navMocks.pathname = '/admin/reports';
    navMocks.searchParams = new URLSearchParams();
  });

  afterEach(() => {
    vi.useRealTimers();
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
    expect(within(table).getByText('Rider earnings (order date)')).toBeInTheDocument();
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

  it('displays formatted current range on trigger and opens DayPicker popover with nav, dropdowns, and future dates disabled', () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00+05:30'), toFake: ['Date'] });

    render(<ReportsClient initialData={multiDayReport} />);

    const trigger = screen.getByTestId('report-range-trigger');
    expect(trigger).toHaveTextContent('10 Dec 2026 – 12 Dec 2026');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /Select report date range/i });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Previous Month/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Next Month/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('combobox', { name: /Month/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('combobox', { name: /Year/i })).toBeInTheDocument();

    // Today (Dec 18) is enabled; future day (Dec 19) is disabled
    const dec18 = within(dialog).getByRole('button', { name: /December 18th, 2026/i });
    const dec19 = within(dialog).getByRole('button', { name: /December 19th, 2026/i });
    expect(dec18).not.toBeDisabled();
    expect(dec19).toBeDisabled();
  });

  it('selecting start then end day updates URL, calls getDailyReport, closes popover, and re-renders totals, status summary, headings, and table rows', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00+05:30'), toFake: ['Date'] });

    const nextReport: reportActions.DailyReport = {
      range: { start: '2026-12-03', end: '2026-12-05' },
      totals: {
        totalOrders: 8,
        totalRevenue: 1950,
        ordersByStatus: { delivered: 6, preparing: 2 },
      },
      days: [
        { date: '2026-12-03', orderCount: 3, revenue: 700, riderPayout: 90, netMargin: 640 },
        { date: '2026-12-04', orderCount: 2, revenue: 450, riderPayout: 60, netMargin: 410 },
        { date: '2026-12-05', orderCount: 3, revenue: 800, riderPayout: 100, netMargin: 730 },
      ],
    };

    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: true,
      data: nextReport,
    });

    render(<ReportsClient initialData={multiDayReport} />);

    fireEvent.click(screen.getByTestId('report-range-trigger'));
    const dialog = screen.getByRole('dialog', { name: /Select report date range/i });

    // Click start day (Dec 3) — popover stays open and does not navigate yet
    fireEvent.click(within(dialog).getByRole('button', { name: /December 3rd, 2026/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(navMocks.push).not.toHaveBeenCalled();
    expect(reportActions.getDailyReport).not.toHaveBeenCalled();

    // Click end day (Dec 5) — closes popover, updates URL, fetches & renders new range
    fireEvent.click(within(dialog).getByRole('button', { name: /December 5th, 2026/i }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navMocks.push).toHaveBeenCalledWith(
      '/admin/reports?start=2026-12-03&end=2026-12-05',
      { scroll: false },
    );
    expect(reportActions.getDailyReport).toHaveBeenCalledWith({
      start: '2026-12-03',
      end: '2026-12-05',
    });

    expect(await screen.findByText(/Daily Breakdown — 3 Dec 2026 – 5 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByTestId('report-range-trigger')).toHaveTextContent('3 Dec 2026 – 5 Dec 2026');
    expect(screen.getByText(/Orders by Status — 3 Dec 2026 – 5 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByText('₹1,950')).toBeInTheDocument();
    expect(screen.getByText('preparing: 2')).toBeInTheDocument();

    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(within(table).getByText('Thu, 3 Dec')).toBeInTheDocument();
    expect(within(table).getByText('Fri, 4 Dec')).toBeInTheDocument();
    expect(within(table).getByText('Sat, 5 Dec')).toBeInTheDocument();
  });

  it('clicking the same day twice selects a single-day report with 1 table row', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00+05:30'), toFake: ['Date'] });

    const singleDecReport: reportActions.DailyReport = {
      range: { start: '2026-12-08', end: '2026-12-08' },
      totals: {
        totalOrders: 4,
        totalRevenue: 1100,
        ordersByStatus: { delivered: 4 },
      },
      days: [
        { date: '2026-12-08', orderCount: 4, revenue: 1100, riderPayout: 120, netMargin: 980 },
      ],
    };

    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: true,
      data: singleDecReport,
    });

    render(<ReportsClient initialData={multiDayReport} />);

    fireEvent.click(screen.getByTestId('report-range-trigger'));
    const dialog = screen.getByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: /December 8th, 2026/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: /December 8th, 2026/i }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navMocks.push).toHaveBeenCalledWith(
      '/admin/reports?start=2026-12-08&end=2026-12-08',
      { scroll: false },
    );

    expect(await screen.findByText(/Daily Breakdown — 8 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByTestId('report-range-trigger')).toHaveTextContent('8 Dec 2026');
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('Tue, 8 Dec')).toBeInTheDocument();
  });

  it('supports previous month navigation and month/year dropdown jump to select earlier dates', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00+05:30'), toFake: ['Date'] });

    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: true,
      data: singleDayReport,
    });

    render(<ReportsClient initialData={multiDayReport} />);
    fireEvent.click(screen.getByTestId('report-range-trigger'));

    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Previous Month/i }));

    // Jump via month dropdown to October 2026 and back via Previous Month / month dropdown
    const monthSelect = within(dialog).getByRole('combobox', { name: /Month/i });
    fireEvent.change(monthSelect, { target: { value: '9' } }); // October (0-indexed)
    expect(within(dialog).getByRole('button', { name: /October 15th, 2026/i })).toBeInTheDocument();

    // Jump to November 2026 via dropdown (or Next Month) and pick Nov 6
    fireEvent.change(monthSelect, { target: { value: '10' } });
    const nov6 = within(dialog).getByRole('button', { name: /November 6th, 2026/i });
    fireEvent.click(nov6);
    fireEvent.click(within(dialog).getByRole('button', { name: /November 6th, 2026/i }));

    expect(navMocks.push).toHaveBeenCalledWith(
      '/admin/reports?start=2026-11-06&end=2026-11-06',
      { scroll: false },
    );
    expect(await screen.findByText('Fri, 6 Nov')).toBeInTheDocument();
  });

  it('dismisses popover on Escape or outside click without committing an incomplete selection', () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00+05:30'), toFake: ['Date'] });

    render(<ReportsClient initialData={multiDayReport} />);

    fireEvent.click(screen.getByTestId('report-range-trigger'));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /December 2nd, 2026/i }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navMocks.push).not.toHaveBeenCalled();
    expect(screen.getByTestId('report-range-trigger')).toHaveTextContent('10 Dec 2026 – 12 Dec 2026');

    fireEvent.click(screen.getByTestId('report-range-trigger'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navMocks.push).not.toHaveBeenCalled();
  });

  it('syncs displayed report when initialData updates (browser back/forward or server navigation) and guards stale fetches', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00+05:30'), toFake: ['Date'] });

    let resolveSlow!: (value: { success: boolean; data: reportActions.DailyReport }) => void;
    const slowPromise = new Promise<{ success: boolean; data: reportActions.DailyReport }>((res) => {
      resolveSlow = res;
    });
    vi.mocked(reportActions.getDailyReport).mockReturnValueOnce(slowPromise);

    const { rerender } = render(<ReportsClient initialData={multiDayReport} />);

    // Start slow client selection
    fireEvent.click(screen.getByTestId('report-range-trigger'));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /December 1st, 2026/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: /December 2nd, 2026/i }));

    // Before slow fetch resolves, server updates initialData (e.g. back/forward navigation)
    rerender(<ReportsClient initialData={singleDayReport} />);
    expect(screen.getByTestId('report-range-trigger')).toHaveTextContent('6 Nov 2026');
    expect(screen.getByText('Fri, 6 Nov')).toBeInTheDocument();

    // Now the stale client promise resolves — must be ignored!
    resolveSlow({
      success: true,
      data: {
        ...multiDayReport,
        range: { start: '2026-12-01', end: '2026-12-02' },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId('report-range-trigger')).toHaveTextContent('6 Nov 2026');
    });
  });

  it('AdminReportsPage falls back without error state when invalid URL params are passed', async () => {
    const defaultSevenDayReport: reportActions.DailyReport = {
      range: { start: '2026-12-12', end: '2026-12-18' },
      totals: {
        totalOrders: 3,
        totalRevenue: 600,
        ordersByStatus: { delivered: 3 },
      },
      days: [
        { date: '2026-12-12', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-13', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-14', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-15', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-16', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-17', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
        { date: '2026-12-18', orderCount: 3, revenue: 600, riderPayout: 60, netMargin: 540 },
      ],
    };

    vi.mocked(reportActions.getDailyReport).mockResolvedValueOnce({
      success: true,
      data: defaultSevenDayReport,
    });

    const ui = await AdminReportsPage({
      searchParams: Promise.resolve({ start: '2026-02-30', end: '2026-12-25' }),
    });
    render(ui);

    expect(reportActions.getDailyReport).toHaveBeenCalledWith({
      start: '2026-02-30',
      end: '2026-12-25',
    });
    expect(screen.queryByText('Could not load reports')).not.toBeInTheDocument();
    expect(screen.getByTestId('report-range-trigger')).toHaveTextContent('12 Dec 2026 – 18 Dec 2026');
  });
});
