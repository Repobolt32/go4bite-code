import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockGte: vi.fn(),
  mockLt: vi.fn(),
  mockIs: vi.fn(),
  mockOrder: vi.fn(),
  mockRange: vi.fn(),
  mockFrom: vi.fn(),
  mockVerifyAdminSession: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: mocks.mockFrom,
  },
}));

import { getDailyReport } from '@/app/actions/reportActions';

const FIXED_NOW = new Date('2026-12-18T12:00:00+05:30');
const TODAY_IST = '2026-12-18';

describe('reportActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });

    const chain = {
      select: mocks.mockSelect,
      gte: mocks.mockGte,
      lt: mocks.mockLt,
      is: mocks.mockIs,
      order: mocks.mockOrder,
      range: mocks.mockRange,
    };

    mocks.mockFrom.mockReturnValue(chain);
    mocks.mockSelect.mockReturnValue(chain);
    mocks.mockGte.mockReturnValue(chain);
    mocks.mockLt.mockReturnValue(chain);
    mocks.mockIs.mockReturnValue(chain);
    mocks.mockOrder.mockReturnValue(chain);
    mocks.mockRange.mockResolvedValue({ data: [], error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should reject unauthorized user', async () => {
    mocks.mockVerifyAdminSession.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

    const result = await getDailyReport();
    expect(result.success).toBe(false);
    expect(result.error).toBe('Unauthorized');
    expect(mocks.mockFrom).not.toHaveBeenCalled();
  });

  it('defaults to last 7 days (today - 6 through today IST) with zero-filled ascending days when called with no arguments', async () => {
    mocks.mockRange.mockResolvedValueOnce({ data: [], error: null });

    const result = await getDailyReport();

    expect(result.success).toBe(true);
    expect(result.data?.range).toEqual({ start: '2026-12-12', end: '2026-12-18' });
    expect(result.data?.totals).toEqual({
      totalOrders: 0,
      totalRevenue: 0,
      ordersByStatus: {},
    });
    expect(result.data?.days).toEqual([
      { date: '2026-12-12', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
      { date: '2026-12-13', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
      { date: '2026-12-14', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
      { date: '2026-12-15', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
      { date: '2026-12-16', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
      { date: '2026-12-17', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
      { date: '2026-12-18', orderCount: 0, revenue: 0, riderPayout: 0, netMargin: 0 },
    ]);
  });

  it('validates and clamps requested ranges (single-day, inverted swap, malformed, future-ended, >90 days)', async () => {
    // Single-day range
    mocks.mockRange.mockResolvedValueOnce({ data: [], error: null });
    const single = await getDailyReport({ start: '2026-12-15', end: '2026-12-15' });
    expect(single.data?.range).toEqual({ start: '2026-12-15', end: '2026-12-15' });
    expect(single.data?.days).toHaveLength(1);
    expect(single.data?.days[0].date).toBe('2026-12-15');

    // Inverted range -> swapped
    mocks.mockRange.mockResolvedValueOnce({ data: [], error: null });
    const inverted = await getDailyReport({ start: '2026-12-16', end: '2026-12-14' });
    expect(inverted.data?.range).toEqual({ start: '2026-12-14', end: '2026-12-16' });
    expect(inverted.data?.days.map(d => d.date)).toEqual(['2026-12-14', '2026-12-15', '2026-12-16']);

    // Malformed -> fallback to default 7-day
    mocks.mockRange.mockResolvedValueOnce({ data: [], error: null });
    const malformed = await getDailyReport({ start: '2026-02-30', end: '2026-12-18' });
    expect(malformed.data?.range).toEqual({ start: '2026-12-12', end: '2026-12-18' });

    // Future-ended -> fallback to default 7-day
    mocks.mockRange.mockResolvedValueOnce({ data: [], error: null });
    const future = await getDailyReport({ start: '2026-12-15', end: '2026-12-19' });
    expect(future.data?.range).toEqual({ start: '2026-12-12', end: '2026-12-18' });

    // Over 90 days (91 days: 2026-09-19 .. 2026-12-18) -> fallback to default 7-day
    mocks.mockRange.mockResolvedValueOnce({ data: [], error: null });
    const over90 = await getDailyReport({ start: '2026-09-19', end: '2026-12-18' });
    expect(over90.data?.range).toEqual({ start: '2026-12-12', end: '2026-12-18' });
  });

  it('uses inclusive IST start midnight and exclusive end+1 midnight bounds and attributes orders by IST day', async () => {
    // Range: 2026-12-10 through 2026-12-11
    // startIso = 2026-12-09T18:30:00.000Z (inclusive)
    // endExclusiveIso = 2026-12-11T18:30:00.000Z (exclusive)
    const seededOrders = [
      // Just before start: 2026-12-09T23:59:59+05:30 = 2026-12-09T18:29:59.000Z -> outside range
      { id: 'out-before', order_status: 'delivered', payment_status: 'paid', total_amount: 999, delivery_fee: 0, created_at: '2026-12-09T18:29:59.000Z', rider_id: null, rider_earning: null },
      // Exactly at start: 2026-12-10T00:00:00+05:30 = 2026-12-09T18:30:00.000Z -> 2026-12-10
      { id: 'in-start', order_status: 'delivered', payment_status: 'paid', total_amount: 200, delivery_fee: 20, created_at: '2026-12-09T18:30:00.000Z', rider_id: 'r1', rider_earning: 30 },
      // Late night 2026-12-10 IST: 2026-12-10T23:55:00+05:30 = 2026-12-10T18:25:00.000Z -> 2026-12-10
      { id: 'in-d1-late', order_status: 'delivered', payment_status: 'paid', total_amount: 300, delivery_fee: 30, created_at: '2026-12-10T18:25:00.000Z', rider_id: 'r1', rider_earning: 40 },
      // Just after midnight IST on 2026-12-11: 2026-12-10T18:35:00.000Z (00:05 IST on 11th) -> 2026-12-11
      { id: 'in-d2-early', order_status: 'confirmed', payment_status: 'paid', total_amount: 150, delivery_fee: 15, created_at: '2026-12-10T18:35:00.000Z', rider_id: null, rider_earning: null },
      // Exactly at endExclusiveIso: 2026-12-12T00:00:00+05:30 = 2026-12-11T18:30:00.000Z -> outside range
      { id: 'out-after', order_status: 'delivered', payment_status: 'paid', total_amount: 888, delivery_fee: 0, created_at: '2026-12-11T18:30:00.000Z', rider_id: null, rider_earning: null },
    ];

    // Simulate Supabase filtering with gte/lt arguments captured
    let capturedGte = '';
    let capturedLt = '';
    mocks.mockGte.mockImplementation((_col: string, val: string) => {
      capturedGte = val;
      return {
        lt: mocks.mockLt,
      };
    });
    mocks.mockLt.mockImplementation((_col: string, val: string) => {
      capturedLt = val;
      return {
        is: mocks.mockIs,
      };
    });
    mocks.mockRange.mockImplementation(() => {
      const filtered = seededOrders.filter(
        (o) => o.created_at >= capturedGte && o.created_at < capturedLt,
      );
      return Promise.resolve({ data: filtered, error: null });
    });

    const result = await getDailyReport({ start: '2026-12-10', end: '2026-12-11' });

    expect(result.success).toBe(true);
    expect(mocks.mockGte).toHaveBeenCalledWith('created_at', '2026-12-09T18:30:00.000Z');
    expect(mocks.mockLt).toHaveBeenCalledWith('created_at', '2026-12-11T18:30:00.000Z');
    expect(mocks.mockIs).toHaveBeenCalledWith('deleted_at', null);

    expect(result.data?.totals).toEqual({
      totalOrders: 3,
      totalRevenue: 180 + 270 + 135,
      ordersByStatus: {
        delivered: 2,
        confirmed: 1,
      },
    });
    expect(result.data?.days).toEqual([
      {
        date: '2026-12-10',
        orderCount: 2,
        revenue: 450,
        riderPayout: 70,
        netMargin: 500 - 70,
      },
      {
        date: '2026-12-11',
        orderCount: 1,
        revenue: 135,
        riderPayout: 0,
        netMargin: 150,
      },
    ]);
  });

  it('paginates beyond 1,000 rows with stable ordering until a short page is returned', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: `o-${String(i).padStart(4, '0')}`,
      order_status: 'delivered',
      payment_status: 'paid',
      total_amount: 110,
      delivery_fee: 10,
      created_at: '2026-12-17T06:00:00.000Z',
      rider_id: 'r1',
      rider_earning: 10,
    }));
    const page2 = Array.from({ length: 250 }, (_, i) => ({
      id: `o-${String(1000 + i).padStart(4, '0')}`,
      order_status: 'delivered',
      payment_status: 'paid',
      total_amount: 220,
      delivery_fee: 20,
      created_at: '2026-12-18T06:00:00.000Z',
      rider_id: 'r1',
      rider_earning: 20,
    }));

    mocks.mockRange
      .mockResolvedValueOnce({ data: page1, error: null })
      .mockResolvedValueOnce({ data: page2, error: null });

    const result = await getDailyReport({ start: '2026-12-17', end: '2026-12-18' });

    expect(result.success).toBe(true);
    expect(mocks.mockRange).toHaveBeenCalledTimes(2);
    expect(mocks.mockRange).toHaveBeenNthCalledWith(1, 0, 999);
    expect(mocks.mockRange).toHaveBeenNthCalledWith(2, 1000, 1999);
    expect(mocks.mockOrder).toHaveBeenNthCalledWith(1, 'created_at', { ascending: true });
    expect(mocks.mockOrder).toHaveBeenNthCalledWith(2, 'id', { ascending: true });

    expect(result.data?.totals).toEqual({
      totalOrders: 1250,
      totalRevenue: 1000 * 100 + 250 * 200,
      ordersByStatus: { delivered: 1250 },
    });
    expect(result.data?.days).toEqual([
      {
        date: '2026-12-17',
        orderCount: 1000,
        revenue: 100_000,
        riderPayout: 10_000,
        netMargin: 110_000 - 10_000,
      },
      {
        date: '2026-12-18',
        orderCount: 250,
        revenue: 50_000,
        riderPayout: 5_000,
        netMargin: 55_000 - 5_000,
      },
    ]);
  });

  it('should count revenue only for paid non-cancelled orders across the range', async () => {
    const nowIso = FIXED_NOW.toISOString();
    const orders = [
      { id: 'o-1', order_status: 'confirmed', payment_status: 'paid', total_amount: 500, delivery_fee: 50, created_at: nowIso, rider_id: null, rider_earning: null },
      { id: 'o-2', order_status: 'delivered', payment_status: 'paid', total_amount: 300, delivery_fee: 30, created_at: nowIso, rider_id: null, rider_earning: null },
      { id: 'o-3', order_status: 'cancelled', payment_status: 'paid', total_amount: 400, delivery_fee: 40, created_at: nowIso, rider_id: null, rider_earning: null },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();

    expect(result.success).toBe(true);
    // o-3 is cancelled+paid — revenue must exclude it even though payment is 'paid'
    // (500-50) + (300-30) = 450 + 270 = 720
    expect(result.data?.totals.totalRevenue).toBe(720);
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);
    expect(todayRow?.revenue).toBe(720);
  });

  it('unpaid/abandoned order contributes zero to totalRevenue and day revenue', async () => {
    const nowIso = FIXED_NOW.toISOString();
    const orders = [
      { id: 'o-1', order_status: 'created', payment_status: 'pending', total_amount: 500, delivery_fee: 50, created_at: nowIso, rider_id: null, rider_earning: null },
      { id: 'o-2', order_status: 'delivered', payment_status: 'paid', total_amount: 300, delivery_fee: 30, created_at: nowIso, rider_id: 'rider-1', rider_earning: 80 },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();

    expect(result.success).toBe(true);
    expect(result.data?.totals.totalRevenue).toBe(270);
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);
    expect(todayRow?.revenue).toBe(270);
  });

  it('cancelled, requires_refund, and refund_processing orders contribute zero to revenue', async () => {
    const nowIso = FIXED_NOW.toISOString();
    const orders = [
      { id: 'o-1', order_status: 'cancelled', payment_status: 'pending', total_amount: 500, delivery_fee: 50, created_at: nowIso, rider_id: null, rider_earning: null },
      { id: 'o-2', order_status: 'cancelled', payment_status: 'requires_refund', total_amount: 300, delivery_fee: 30, created_at: nowIso, rider_id: null, rider_earning: null },
      { id: 'o-3', order_status: 'cancelled', payment_status: 'refund_processing', total_amount: 300, delivery_fee: 30, created_at: nowIso, rider_id: null, rider_earning: null },
      { id: 'o-4', order_status: 'cancelled', payment_status: 'refunded', total_amount: 400, delivery_fee: 40, created_at: nowIso, rider_id: null, rider_earning: null },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();

    expect(result.success).toBe(true);
    expect(result.data?.totals.totalRevenue).toBe(0);
    expect(result.data?.totals.totalOrders).toBe(4);
    expect(result.data?.totals.ordersByStatus).toEqual({ cancelled: 4 });
  });

  it('ordersByStatus counts span the entire range and are unaffected by payment_status', async () => {
    const orders = [
      { id: 'o-1', order_status: 'created', payment_status: 'pending', total_amount: 500, delivery_fee: 50, created_at: '2026-12-12T10:00:00+05:30', rider_id: null, rider_earning: null },
      { id: 'o-2', order_status: 'confirmed', payment_status: 'paid', total_amount: 300, delivery_fee: 30, created_at: '2026-12-14T10:00:00+05:30', rider_id: null, rider_earning: null },
      { id: 'o-3', order_status: 'cancelled', payment_status: 'refunded', total_amount: 400, delivery_fee: 40, created_at: '2026-12-15T10:00:00+05:30', rider_id: null, rider_earning: null },
      { id: 'o-4', order_status: 'delivered', payment_status: 'paid', total_amount: 200, delivery_fee: 20, created_at: '2026-12-17T10:00:00+05:30', rider_id: 'r1', rider_earning: 25 },
      { id: 'o-5', order_status: 'confirmed', payment_status: 'pending', total_amount: 150, delivery_fee: 15, created_at: '2026-12-18T10:00:00+05:30', rider_id: null, rider_earning: null },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();

    expect(result.success).toBe(true);
    expect(result.data?.totals.totalOrders).toBe(5);
    expect(result.data?.totals.ordersByStatus).toEqual({
      created: 1,
      confirmed: 2,
      cancelled: 1,
      delivered: 1,
    });
  });

  it('BUG-043: netMargin uses gross revenue minus rider payout (delivery fee not subtracted twice)', async () => {
    const orders = [
      { id: 'o-1', order_status: 'delivered', payment_status: 'paid', total_amount: 230, delivery_fee: 30, created_at: FIXED_NOW.toISOString(), rider_id: 'rider-1', rider_earning: 32 },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);

    expect(todayRow?.revenue).toBe(200);
    expect(todayRow?.riderPayout).toBe(32);
    // 230 (gross) - 32 (rider) = 198; NOT 200 - 32 = 168.
    expect(todayRow?.netMargin).toBe(198);
  });

  it('sums full trip payouts (base + return + peak) in riderPayout and subtracts from netMargin', async () => {
    const orders = [
      {
        id: 'o-trip',
        order_status: 'delivered',
        payment_status: 'paid',
        total_amount: 340,
        delivery_fee: 40,
        created_at: FIXED_NOW.toISOString(),
        rider_id: 'rider-1',
        rider_earning: 67, // base 40 + return 12 + peak 15
      },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);

    expect(todayRow?.revenue).toBe(300);
    expect(todayRow?.riderPayout).toBe(67);
    // 340 (gross) - 67 (trip payout) = 273
    expect(todayRow?.netMargin).toBe(273);
  });

  it('keeps rider payout intact for a free-delivery offer and reflects the owner-funded gap in netMargin', async () => {
    const nowIso = FIXED_NOW.toISOString();
    const orders = [
      // Free-delivery offer: customer pays no delivery fee, rider still earns ₹98.
      { id: 'o-free', order_status: 'delivered', payment_status: 'paid', total_amount: 400, delivery_fee: 0, created_at: nowIso, rider_id: 'rider-1', rider_earning: 98 },
      // Lower customer delivery charge: rider payout is the same frozen ₹98.
      { id: 'o-low', order_status: 'delivered', payment_status: 'paid', total_amount: 410, delivery_fee: 10, created_at: nowIso, rider_id: 'rider-1', rider_earning: 98 },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);

    // Revenue excludes delivery fee: 400 + 400 = 800. Payout is frozen: 98 + 98 = 196.
    expect(todayRow?.revenue).toBe(800);
    expect(todayRow?.riderPayout).toBe(196);
    // Gross revenue 810 - 196 payout = 614; owner absorbs the 196 gap against ₹10 fees collected.
    expect(todayRow?.netMargin).toBe(614);
  });

  it('rider payout sums only delivered orders with an assigned rider', async () => {
    const nowIso = FIXED_NOW.toISOString();
    const orders = [
      { id: 'o-1', order_status: 'delivered', payment_status: 'paid', total_amount: 500, delivery_fee: 50, created_at: nowIso, rider_id: 'rider-1', rider_earning: 120 },
      // Paid but NOT delivered — rider payout excluded
      { id: 'o-2', order_status: 'confirmed', payment_status: 'paid', total_amount: 300, delivery_fee: 30, created_at: nowIso, rider_id: 'rider-1', rider_earning: 80 },
      // Delivered without rider_id — rider payout excluded
      { id: 'o-3', order_status: 'delivered', payment_status: 'paid', total_amount: 200, delivery_fee: 20, created_at: nowIso, rider_id: null, rider_earning: 40 },
    ];

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);

    // Revenue: all three paid non-cancelled orders contribute: 450 + 270 + 180 = 900
    expect(todayRow?.revenue).toBe(900);
    // Rider payout: only o-1 counts: 120
    expect(todayRow?.riderPayout).toBe(120);
  });

  it('pays both stops of a delivered batch (no dedup, no bonus) and sums all delivered orders with no nightly bonus', async () => {
    const nowIso = FIXED_NOW.toISOString();
    const orders = Array.from({ length: 6 }, (_, i) => ({
      id: `s${i}`,
      order_status: 'delivered',
      payment_status: 'paid',
      total_amount: 200,
      delivery_fee: 20,
      created_at: nowIso,
      rider_id: 'r1',
      rider_earning: i < 2 ? 50 : 10,
      batch_id: i < 2 ? 'b1' : null,
    }));

    mocks.mockRange.mockResolvedValueOnce({ data: orders, error: null });

    const result = await getDailyReport();
    const todayRow = result.data?.days.find(d => d.date === TODAY_IST);
    expect(todayRow?.riderPayout).toBe(140);
  });

  it('returns error when database query fails', async () => {
    mocks.mockRange.mockResolvedValueOnce({ data: null, error: { message: 'DB failure' } });

    const result = await getDailyReport();

    expect(result).toEqual({ success: false, error: 'DB failure' });
  });
});
