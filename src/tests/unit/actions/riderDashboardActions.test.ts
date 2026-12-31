import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ verifyRiderToken: vi.fn() }));

vi.mock('@/lib/auth', () => ({
  verifyRiderToken: mocks.verifyRiderToken,
  verifyRiderSession: vi.fn(),
  signRiderSession: vi.fn(),
  refreshRiderToken: vi.fn(),
  verifyAdminSession: vi.fn(),
}));

function chainable(result: unknown, onSelect?: (columns: string) => void) {
  const p = Promise.resolve(result) as unknown as Record<string, unknown> & Promise<unknown>;
  const proxy: unknown = new Proxy(() => proxy, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === 'catch') return p[prop].bind(p);
      if (prop === 'select' && onSelect) {
        return (columns: string) => {
          onSelect(columns);
          return proxy;
        };
      }
      return proxy;
    },
  });
  return proxy;
}

const fromMock = vi.fn();
const rpcMock = vi.fn();
vi.mock('@/lib/supabaseAdmin', () => ({ supabaseAdmin: { from: fromMock, rpc: rpcMock } }));
vi.mock('@/lib/logger', () => ({ logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const RIDER = '00000000-0000-0000-0000-000000000001';
const statsRow = { data: { total_deliveries: 50, total_earnings: 30000 } };

function installDb() {
  fromMock.mockReset();
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: { days: [] }, error: null });
  fromMock.mockImplementation((table: string) => {
    if (table === 'riders') return chainable(statsRow);
    return chainable({ data: [], count: 0 }); // orders tables: agg/count/active
  });
}

describe('getRiderDashboardData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installDb();
    mocks.verifyRiderToken.mockResolvedValue({ success: true, session: { id: RIDER, name: 'A', phone: '9' } });
  });

  it('verifies once and returns stats + activeOrders in one call', async () => {
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);
    expect(res.success).toBe(true);
    expect(res.authExpired).toBe(false);
    expect(res.stats?.totalDeliveries).toBe(50);
    expect(res.activeOrders).toEqual([]);
    expect(mocks.verifyRiderToken).toHaveBeenCalledTimes(1);
    expect(res.stats?.weekEarnings).toBe(0);
    expect(res.stats?.weekDeliveries).toBe(0);
    expect(res.penaltyNotice).toBeNull();
    expect(fromMock).toHaveBeenCalledTimes(6); // riders + orders (active + week delivered) + returns (pending + unapplied penalties) + app_settings payout config
    expect(rpcMock).toHaveBeenCalledWith('get_rider_earning_activity_summary', expect.objectContaining({
      p_rider_id: RIDER,
    }));
  });

  it('includes the stored rider payout config in the dashboard payload', async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'app_settings') {
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.maybeSingle = () =>
          Promise.resolve({
            data: {
              rider_base_flat_upto_2_km: 30,
              rider_base_per_km_above_2: 20,
              return_pay_enabled: false,
              return_pay_per_km: 3,
              peak_pay_enabled: false,
              peak_pay_start: null,
              peak_pay_end: null,
              peak_pay_amount: 0,
            },
            error: null,
          });
        return chain;
      }
      return chainable({ data: [], count: 0 });
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.success).toBe(true);
    expect(res.payoutConfig).toEqual({
      flatUpTo2Km: 30,
      perKmAbove2: 20,
      returnPayEnabled: false,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });
  });

  it('auth failure → definitive authExpired, no data queries', async () => {
    mocks.verifyRiderToken.mockResolvedValue({ success: false, error: 'Unauthorized' });
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);
    expect(res).toEqual({ success: false, authExpired: true });
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('DB unavailable during token verify → transient response, not authExpired', async () => {
    mocks.verifyRiderToken.mockResolvedValue({
      success: false,
      error: 'Service Unavailable',
      unavailable: true,
    });
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);
    expect(res).toEqual({
      success: false,
      authExpired: false,
      error: 'Dashboard refresh temporarily unavailable',
    });
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('token/other-rider mismatch or bad uuid → authExpired', async () => {
    mocks.verifyRiderToken.mockResolvedValue({ success: true, session: { id: 'other', name: '', phone: '' } });
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    expect(await getRiderDashboardData('tok', RIDER)).toEqual({ success: false, authExpired: true });
    expect(await getRiderDashboardData('tok', 'not-a-uuid')).toEqual({ success: false, authExpired: true });
  });

  it('active orders read error → activeOrders omitted (not cleared to [])', async () => {
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'orders') {
        ordersCall += 1;
        return ordersCall === 1
          ? chainable({ data: null, error: { message: 'db down' } })
          : chainable({ data: [], count: 0 });
      }
      return chainable({ data: [], count: 0 });
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.success).toBe(true);
    expect(res.authExpired).toBe(false);
    expect(res.activeOrders).toBeUndefined();
    expect(res.stats).toBeDefined();
  });

  it('stats read error → stats omitted, active orders still applied', async () => {
    const activeOrder = { id: 'o1', order_status: 'preparing' };
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'orders') {
        ordersCall += 1;
        return ordersCall === 1
          ? chainable({ data: [activeOrder], error: null })
          : chainable({ data: null, error: { message: 'db down' } });
      }
      return chainable({ data: [], count: 0 });
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.stats).toBeUndefined();
    expect(res.activeOrders).toEqual([activeOrder]);
  });

  it('pending returns read error → pendingReturns omitted, penaltyNotice still derived', async () => {
    const returnsRow = { id: 'r1', order_id: 'o1', created_at: null, penalty_amount: 410 };
    let returnsCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'order_returns') {
        returnsCall += 1;
        return returnsCall === 1
          ? chainable({ data: null, error: { message: 'db down' } })
          : chainable({ data: [returnsRow], error: null });
      }
      return chainable({ data: [], count: 0 });
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.pendingReturns).toBeUndefined();
    expect(res.penaltyNotice).toEqual({ count: 1, total: 410 });
  });

  it('unapplied penalties read error → penaltyNotice omitted (banner keeps its last value)', async () => {
    let returnsCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'order_returns') {
        returnsCall += 1;
        return returnsCall === 1
          ? chainable({ data: [], error: null })
          : chainable({ data: null, error: { message: 'db down' } });
      }
      return chainable({ data: [], count: 0 });
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.pendingReturns).toEqual([]);
    expect(res.penaltyNotice).toBeUndefined();
  });

  it('pendingReturns carry the order identity the return card renders (issue #107)', async () => {
    const returnRow = {
      id: 'r1',
      order_id: 'o1',
      created_at: '2026-12-13T00:00:00.000Z',
      orders: {
        friendly_id: 'AB-1042',
        customer_name: 'Asha Verma',
        customer_phone: '9876543210',
        cancel_reason: 'Customer cancelled after pickup',
        customer_help_message: 'Please hand it back at the counter',
        total_amount: 349,
      },
    };
    const selected: string[] = [];
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'order_returns') {
        return chainable({ data: [returnRow], error: null }, (columns) => selected.push(columns));
      }
      return chainable({ data: [], count: 0 });
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    // The read must actually request the embedded order identity; otherwise
    // every card would silently fall back even though the mapping is correct.
    const identitySelect = selected.find((columns) => columns.includes('orders('));
    expect(identitySelect).toBeDefined();
    for (const column of [
      'friendly_id',
      'customer_name',
      'customer_phone',
      'cancel_reason',
      'customer_help_message',
      'total_amount',
    ]) {
      expect(identitySelect).toContain(column);
    }

    expect(res.pendingReturns).toEqual([{
      returnId: 'r1',
      orderId: 'o1',
      createdAt: '2026-12-13T00:00:00.000Z',
      friendlyId: 'AB-1042',
      customerName: 'Asha Verma',
      customerPhone: '9876543210',
      cancelReason: 'Customer cancelled after pickup',
      customerHelpMessage: 'Please hand it back at the counter',
      totalAmount: 349,
    }]);
  });

  it('derives penaltyNotice from the penalties the next payout deducts', async () => {
    const returnsRow = { id: 'r1', order_id: 'o1', created_at: null, penalty_amount: 410 };
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') return chainable(statsRow);
      if (table === 'order_returns') return chainable({ data: [returnsRow], error: null });
      return chainable({ data: [], count: 0 });
    });
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);
    expect(res.success).toBe(true);
    expect(res.penaltyNotice).toEqual({ count: 1, total: 410 });
  });

  it('adds the rider outstanding debt to the unapplied penalties deducted next payout', async () => {
    const returnsRow = { id: 'r1', order_id: 'o1', created_at: null, penalty_amount: 410 };
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') {
        return chainable({
          data: {
            total_deliveries: 50,
            total_earnings: 30000,
            outstanding_penalty_debt: 250,
          },
        });
      }
      if (table === 'order_returns') return chainable({ data: [returnsRow], error: null });
      return chainable({ data: [], count: 0 });
    });
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);
    expect(res.penaltyNotice).toEqual({ count: 1, total: 660 });
  });

  it('reads only unapplied positive penalties, rider-wide', async () => {
    const filters: Record<string, unknown> = {};
    let returnsCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') {
        return chainable({
          data: {
            total_deliveries: 0,
            total_earnings: 0,
            outstanding_penalty_debt: 0,
          },
        });
      }
      if (table === 'order_returns') {
        returnsCall += 1;
        if (returnsCall !== 2) return chainable({ data: [], error: null }); // pending returns
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.gt = (col: string, val: unknown) => {
          filters.gt = [col, val];
          return chain;
        };
        chain.is = (col: string, val: unknown) => {
          filters.is = [...((filters.is as unknown[][]) ?? []), [col, val]];
          return chain;
        };
        chain.then = (
          resolve: (value: unknown) => unknown,
          reject?: (reason: unknown) => unknown,
        ) => Promise.resolve({ data: [{ id: 'r1', penalty_amount: 410 }], error: null }).then(resolve, reject);
        return chain;
      }
      return chainable({ data: [], count: 0 });
    });
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(filters).toEqual({
      gt: ['penalty_amount', 0],
      is: [
        ['penalty_applied_at', null],
        ['penalty_applied_settlement_id', null],
        ['penalty_reserved_settlement_id', null],
      ],
    });
    expect(res.penaltyNotice).toEqual({ count: 1, total: 410 });
  });

  it('RD-4 & RD-5: exactly 1 auth verification and 7 data queries (riders 1 + orders 2 + returns 2 + app_settings 1 + activity rpc 1)', async () => {
    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    await getRiderDashboardData('tok', RIDER);
    expect(mocks.verifyRiderToken).toHaveBeenCalledTimes(1);
    const tableCalls = fromMock.mock.calls.map((c) => c[0]);
    expect(tableCalls.filter((t) => t === 'riders')).toHaveLength(1);
    expect(tableCalls.filter((t) => t === 'orders')).toHaveLength(2);
    expect(tableCalls.filter((t) => t === 'order_returns')).toHaveLength(2);
    expect(tableCalls.filter((t) => t === 'app_settings')).toHaveLength(1);
    expect(fromMock).toHaveBeenCalledTimes(6);
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it('a hung data read times out and returns partial data without claiming auth expiry', async () => {
    vi.useFakeTimers();
    try {
      fromMock.mockImplementation((table: string) => {
        if (table === 'riders') {
          return chainable({ data: { total_deliveries: 5, total_earnings: 1000 }, error: null });
        }
        return chainable(new Promise<never>(() => {}));
      });

      const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
      const pending = getRiderDashboardData('tok', RIDER);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(6_000);
      const res = await pending;

      expect(res.success).toBe(true);
      expect(res.authExpired).toBe(false);
      expect(res.stats).toBeUndefined();
      expect(res.activeOrders).toBeUndefined();
      expect(res.pendingReturns).toBeUndefined();
      expect(res.penaltyNotice).toBeUndefined();
      expect(res.payoutConfig).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hung token verification times out without triggering the logout streak', async () => {
    vi.useFakeTimers();
    try {
      mocks.verifyRiderToken.mockReturnValue(new Promise(() => {}));

      const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
      const pending = getRiderDashboardData('tok', RIDER);
      await vi.advanceTimersByTimeAsync(6_000);
      const res = await pending;

      expect(res).toEqual({
        success: false,
        authExpired: false,
        error: 'Dashboard refresh timed out',
      });
      expect(fromMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getRiderDashboardData earnings breakdown (issue #155)', () => {
  interface QueryProbe {
    table: string;
    eqs: Record<string, unknown>;
    nots: Array<[string, string, unknown]>;
    ins: Record<string, unknown[]>;
    isNulls: Record<string, unknown>;
    gtes: Record<string, string>;
    lts: Record<string, string>;
  }

  function applyTimeWindow(rows: Array<Record<string, unknown>>, probe: QueryProbe) {
    return rows.filter((row) => {
      for (const [col, bound] of Object.entries(probe.gtes)) {
        const val = row[col];
        if (typeof val !== 'string' || Date.parse(val) < Date.parse(bound)) return false;
      }
      for (const [col, bound] of Object.entries(probe.lts)) {
        const val = row[col];
        if (typeof val !== 'string' || Date.parse(val) >= Date.parse(bound)) return false;
      }
      return true;
    });
  }

  function installScenarioDb(params: {
    rider?: Record<string, unknown>;
    delivered?: Array<Record<string, unknown>>;
    activityDays?: Array<{
      date: string;
      deliveredEarnings: number;
      cancelledEarnings: number;
      otherEarnings: number;
    }>;
    rpcError?: { message: string } | null;
  }) {
    const probes: QueryProbe[] = [];
    rpcMock.mockReset();
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === 'get_rider_earning_activity_summary') {
        if (params.rpcError) return { data: null, error: params.rpcError };
        return { data: { days: params.activityDays ?? [] }, error: null };
      }
      return { error: null };
    });
    fromMock.mockReset();
    fromMock.mockImplementation((table: string) => {
      const probe: QueryProbe = { table, eqs: {}, nots: [], ins: {}, isNulls: {}, gtes: {}, lts: {} };
      probes.push(probe);

      const resolveData = () => {
        if (table === 'riders') {
          return {
            data: params.rider ?? { total_deliveries: 10, total_earnings: 5000, outstanding_penalty_debt: 0 },
            error: null,
          };
        }
        if (table === 'orders') {
          if (probe.eqs.order_status === 'delivered') {
            return { data: applyTimeWindow(params.delivered ?? [], probe), error: null };
          }
          return { data: [], error: null };
        }
        return { data: [], error: null };
      };

      const chain: Record<string, unknown> = {};
      const proxy: unknown = new Proxy(chain, {
        get: (_t, prop) => {
          if (prop === 'then' || prop === 'catch') {
            const p = Promise.resolve(resolveData());
            return p[prop].bind(p);
          }
          if (prop === 'eq') {
            return (col: string, val: unknown) => {
              probe.eqs[col] = val;
              return proxy;
            };
          }
          if (prop === 'not') {
            return (col: string, op: string, val: unknown) => {
              probe.nots.push([col, op, val]);
              return proxy;
            };
          }
          if (prop === 'in') {
            return (col: string, vals: unknown[]) => {
              probe.ins[col] = vals;
              return proxy;
            };
          }
          if (prop === 'is') {
            return (col: string, val: unknown) => {
              probe.isNulls[col] = val;
              return proxy;
            };
          }
          if (prop === 'gte') {
            return (col: string, val: string) => {
              probe.gtes[col] = val;
              return proxy;
            };
          }
          if (prop === 'lt') {
            return (col: string, val: string) => {
              probe.lts[col] = val;
              return proxy;
            };
          }
          return () => proxy;
        },
      });
      return proxy;
    });
    return probes;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Wednesday 2026-12-16 14:00 IST (same week starts Monday 2026-12-14 00:00 IST)
    vi.setSystemTime(new Date('2026-12-16T14:00:00+05:30'));
    mocks.verifyRiderToken.mockResolvedValue({ success: true, session: { id: RIDER, name: 'A', phone: '9' } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('includes paid cancelled-after-pickup and confirmed return-leg pay from the activity summary without inflating deliveries or distance', async () => {
    installScenarioDb({
      rider: { total_deliveries: 50, total_earnings: 30000, outstanding_penalty_debt: 100 },
      delivered: [
        { rider_earning: 60, distance_km: 4.5, delivered_at: '2026-12-16T10:00:00+05:30' },
        { rider_earning: 40, distance_km: 2.0, delivered_at: '2026-12-15T18:00:00+05:30' },
      ],
      activityDays: [
        { date: '2026-12-16', deliveredEarnings: 60, cancelledEarnings: 48, otherEarnings: 48 },
        { date: '2026-12-15', deliveredEarnings: 40, cancelledEarnings: 35, otherEarnings: 0 },
        { date: '2026-12-14', deliveredEarnings: 0, cancelledEarnings: 0, otherEarnings: 25 },
      ],
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.success).toBe(true);
    expect(res.stats).toEqual({
      totalDeliveries: 50,
      totalEarnings: 30000,
      todayDeliveries: 1,
      todayEarnings: 60 + 48 + 48,
      todayDistanceKm: 4.5,
      weekDeliveries: 2,
      weekEarnings: 60 + 40 + 48 + 35 + 48 + 25,
      outstandingPenaltyDebt: 100,
    });
    expect(rpcMock).toHaveBeenCalledWith('get_rider_earning_activity_summary', {
      p_rider_id: RIDER,
      p_start: '2026-12-14',
      p_end: '2026-12-16',
    });
  });

  it('uses IST day and week boundaries for delivered counts and reads activity totals from the ledger', async () => {
    const probes = installScenarioDb({
      delivered: [
        // Exact IST today start: 2026-12-16 00:00:00 IST = 2026-12-15T18:30:00.000Z
        { rider_earning: 30, distance_km: 2, delivered_at: '2026-12-15T18:30:00.000Z' },
        // Yesterday 23:59:59.999 IST: week-only, not today
        { rider_earning: 40, distance_km: 3, delivered_at: '2026-12-15T18:29:59.999Z' },
        // Exact Monday 00:00:00 IST: 2026-12-14 00:00:00 IST = 2026-12-13T18:30:00.000Z
        { rider_earning: 20, distance_km: 1, delivered_at: '2026-12-13T18:30:00.000Z' },
        // Prior Sunday 23:59:59.999 IST: out of week
        { rider_earning: 99, distance_km: 5, delivered_at: '2026-12-13T18:29:59.999Z' },
      ],
      activityDays: [
        { date: '2026-12-16', deliveredEarnings: 30, cancelledEarnings: 45, otherEarnings: 0 },
        { date: '2026-12-15', deliveredEarnings: 40, cancelledEarnings: 0, otherEarnings: 35 },
        { date: '2026-12-14', deliveredEarnings: 20, cancelledEarnings: 0, otherEarnings: 0 },
      ],
    });

    const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
    const res = await getRiderDashboardData('tok', RIDER);

    expect(res.success).toBe(true);
    expect(res.stats).toEqual({
      totalDeliveries: 10,
      totalEarnings: 5000,
      todayDeliveries: 1,
      todayEarnings: 30 + 45,
      todayDistanceKm: 2,
      weekDeliveries: 3,
      weekEarnings: 30 + 40 + 20 + 45 + 35,
      outstandingPenaltyDebt: 0,
    });

    const deliveredProbe = probes.find((p) => p.table === 'orders' && p.eqs.order_status === 'delivered');
    expect(deliveredProbe?.isNulls.deleted_at).toBeNull();
    expect(deliveredProbe?.gtes.delivered_at).toBe('2026-12-13T18:30:00.000Z');
    expect(deliveredProbe?.lts.delivered_at).toBe('2026-12-20T18:30:00.000Z');
    expect(probes.some((p) => p.table === 'orders' && p.eqs.order_status === 'cancelled')).toBe(false);
  });

  it('omits stats when the delivered orders read or activity summary fails', async () => {
    for (const failTarget of ['delivered', 'activity'] as const) {
      installScenarioDb({
        rpcError: failTarget === 'activity' ? { message: 'activity read failed' } : null,
      });
      if (failTarget === 'delivered') {
        const baseImpl = fromMock.getMockImplementation()!;
        let ordersCall = 0;
        fromMock.mockImplementation((table: string) => {
          if (table === 'riders') return chainable(statsRow);
          if (table === 'orders') {
            ordersCall += 1;
            return ordersCall === 1
              ? chainable({ data: [], error: null })
              : chainable({ data: null, error: { message: 'delivered read failed' } });
          }
          return baseImpl(table);
        });
      }

      const { getRiderDashboardData } = await import('@/app/actions/riderActions.server');
      const res = await getRiderDashboardData('tok', RIDER);

      expect(res.success).toBe(true);
      expect(res.stats).toBeUndefined();
      expect(res.activeOrders).toEqual([]);
    }
  });

  it('matches getRiderEarningHistory gross today and week totals for the same rider window rows', async () => {
    const activityDays = [
      { date: '2026-12-16', deliveredEarnings: 60, cancelledEarnings: 48, otherEarnings: 48 },
      { date: '2026-12-15', deliveredEarnings: 40, cancelledEarnings: 0, otherEarnings: 0 },
    ];
    rpcMock.mockReset();
    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === 'get_rider_earning_activity_summary') return { data: { days: activityDays }, error: null };
      if (fn === 'get_rider_ledger_entries') return { data: { total: 0, entries: [] }, error: null };
      if (fn === 'get_rider_settlement_position') {
        return {
          data: {
            rider_id: RIDER,
            outstanding_earnings: 0,
            held_earnings: 0,
            held_count: 0,
            earnings_by_kind: { delivery: 0, cancelled_after_pickup: 0, return_leg: 0 },
            unapplied_penalties: 0,
            debt_outstanding: 0,
            cash_payable: 0,
            pending: null,
            last_payment: null,
            confirmed_paid_total: 0,
            confirmed_payments_count: 0,
          },
          error: null,
        };
      }
      if (fn === 'get_rider_payment_history') return { data: { total: 0, payments: [] }, error: null };
      return { error: null };
    });

    fromMock.mockReset();
    fromMock.mockImplementation((table: string) => {
      if (table === 'riders') {
        return chainable({ data: { total_deliveries: 2, total_earnings: 200, outstanding_penalty_debt: 0 }, error: null });
      }
      if (table === 'orders') {
        return chainable({
          data: [
            { rider_earning: 60, distance_km: 4.5, delivered_at: '2026-12-16T10:00:00+05:30' },
            { rider_earning: 40, distance_km: 2.0, delivered_at: '2026-12-15T18:00:00+05:30' },
          ],
          error: null,
        });
      }
      if (table === 'rider_settlements') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return chain;
      }
      if (table === 'order_returns') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          gt: () => ({ is: () => ({ is: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) }),
          in: () => ({
            gte: () => ({
              order: () => ({
                limit: () => Promise.resolve({ data: [], error: null }),
              }),
            }),
          }),
        };
        return chain;
      }
      return chainable({ data: [], error: null });
    });

    const { getRiderDashboardData, getRiderEarningHistory } = await import('@/app/actions/riderActions.server');
    const [dashboard, earnings] = await Promise.all([
      getRiderDashboardData('tok', RIDER),
      getRiderEarningHistory(RIDER, 'tok'),
    ]);

    expect(dashboard.success).toBe(true);
    expect(earnings.success).toBe(true);
    if (!earnings.success) return;

    const todayBucket = earnings.data.weekDays.find((d) => d.date === '2026-12-16');
    const earningsTodayGross =
      (todayBucket?.deliveredEarnings ?? 0) +
      (todayBucket?.cancelledEarnings ?? 0) +
      (todayBucket?.otherEarnings ?? 0);
    const earningsWeekGross = earnings.data.weekDays.reduce(
      (sum, d) => sum + d.deliveredEarnings + d.cancelledEarnings + d.otherEarnings,
      0,
    );

    expect(dashboard.stats?.todayEarnings).toBe(earningsTodayGross);
    expect(dashboard.stats?.weekEarnings).toBe(earningsWeekGross);
    expect(dashboard.stats?.todayEarnings).toBe(60 + 48 + 48);
    expect(dashboard.stats?.weekEarnings).toBe(60 + 40 + 48 + 48);
  });
});
