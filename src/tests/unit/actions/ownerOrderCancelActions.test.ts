import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockVerifyAdminSession: vi.fn(),
  mockClosePickupCode: vi.fn(),
  mockDissolve: vi.fn(),
  mockExecuteRefund: vi.fn(),
  mockRevalidatePath: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.mockFrom, rpc: vi.fn() },
}));
vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
}));
vi.mock('@/lib/pickupCode', () => ({
  closePickupCode: mocks.mockClosePickupCode,
  mintPickupCode: vi.fn(),
}));
vi.mock('@/lib/batchDissolution', () => ({
  dissolveBatchForOrder: mocks.mockDissolve,
}));
vi.mock('@/lib/refundExecution', () => ({
  executeRefund: mocks.mockExecuteRefund,
  loadRazorpayClient: vi.fn(),
}));
vi.mock('next/cache', () => ({
  revalidatePath: mocks.mockRevalidatePath,
}));
vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { cancelOrderByOwner } from '@/app/actions/ownerOrderCancelActions';
import { ORDER_NOT_RELEASED_ERROR } from '@/lib/cancellation';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const RIDER_ID = '22222222-2222-4222-8222-222222222222';
const BATCH_ID = '33333333-3333-4333-8333-333333333333';
const RESTAURANT_ID = '44444444-4444-4444-8444-444444444444';

type Filter = { method: string; args: unknown[] };

interface RecordedCall {
  table: string;
  kind: 'select' | 'update' | 'other';
  payload?: Record<string, unknown>;
  filters: Filter[];
  selected?: unknown;
}

type Outcome = { data?: unknown; error?: unknown };

function filterRecorder(rec: RecordedCall, chain: Record<string, unknown>) {
  return (method: string) => (...args: unknown[]) => {
    rec.filters.push({ method, args });
    return chain;
  };
}

function makeSelectChain(rec: RecordedCall, outcome: Outcome) {
  rec.kind = 'select';
  const chain: Record<string, unknown> = {};
  const record = filterRecorder(rec, chain);
  chain.select = (cols?: unknown) => {
    rec.selected = cols ?? true;
    return chain;
  };
  chain.eq = record('eq');
  chain.is = record('is');
  chain.not = record('not');
  chain.in = record('in');
  chain.gte = record('gte');
  chain.single = async () => outcome;
  chain.maybeSingle = async () => outcome;
  chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(outcome).then(onFulfilled, onRejected);
  return chain;
}

function makeUpdateChain(rec: RecordedCall, outcome: Outcome, initialPayload?: Record<string, unknown>) {
  rec.kind = 'update';
  if (initialPayload) rec.payload = initialPayload;
  const chain: Record<string, unknown> = {};
  const record = filterRecorder(rec, chain);
  chain.update = (payload: Record<string, unknown>) => {
    rec.payload = payload;
    return chain;
  };
  chain.eq = record('eq');
  chain.is = record('is');
  chain.select = (cols?: unknown) => {
    rec.selected = cols ?? true;
    return chain;
  };
  chain.single = async () => outcome;
  chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(outcome).then(onFulfilled, onRejected);
  return chain;
}

function makeOtherChain(rec: RecordedCall) {
  rec.kind = 'other';
  const outcome: Outcome = { data: null, error: null };
  const chain: Record<string, unknown> = {};
  const self = () => chain;
  chain.select = self;
  chain.eq = self;
  chain.is = self;
  chain.in = self;
  chain.update = (payload: Record<string, unknown>) => {
    rec.payload = payload;
    return chain;
  };
  chain.insert = (payload: Record<string, unknown>) => {
    rec.payload = payload;
    return chain;
  };
  chain.single = async () => outcome;
  chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(outcome).then(onFulfilled, onRejected);
  return chain;
}

interface DbOptions {
  order?: Record<string, unknown> | null;
  fetchError?: unknown;
  updated?: Record<string, unknown> | null;
  updateError?: unknown;
  flagError?: unknown;
}

function installDb(options: DbOptions = {}) {
  const calls: RecordedCall[] = [];
  let orderCalls = 0;
  mocks.mockFrom.mockImplementation((table: string) => {
    const rec: RecordedCall = { table, kind: 'other', filters: [] };
    calls.push(rec);
    if (table !== 'orders') return makeOtherChain(rec);
    const index = orderCalls;
    orderCalls += 1;
    if (index === 0) {
      return makeSelectChain(rec, {
        data: options.order ?? null,
        error: options.fetchError ?? null,
      });
    }
    if (index === 1) {
      return makeUpdateChain(rec, {
        data: options.updated ?? null,
        error: options.updateError ?? null,
      });
    }
    return makeUpdateChain(rec, { data: null, error: options.flagError ?? null });
  });
  return calls;
}

function ordersUpdates(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((c) => c.table === 'orders' && c.kind === 'update');
}

function orderDefaults(): Record<string, unknown> {
  const released = new Date(Date.now() - 60_000).toISOString();
  return {
    id: ORDER_ID,
    order_status: 'preparing',
    payment_status: 'paid',
    payment_method: 'online',
    created_at: released,
    paid_at: released,
    rider_id: null,
    total_amount: 240,
    batch_id: null,
    razorpay_payment_id: 'pay_TEST_123',
    delivered_at: null,
    restaurant_id: RESTAURANT_ID,
    cancellation_refund_amount: 0,
  };
}

function orderRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...orderDefaults(), ...overrides };
}

function updatedDefaults(): Record<string, unknown> {
  return {
    id: ORDER_ID,
    order_status: 'cancelled',
    cancelled_by: 'owner',
    cancellation_stage: 1,
    cancellation_refund_amount: 240,
    payment_status: 'requires_refund',
    razorpay_payment_id: 'pay_TEST_123',
  };
}

function updatedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...updatedDefaults(), ...overrides };
}

const insideWindow = () => new Date(Date.now() - 5_000).toISOString();
const releasedAt = () => new Date(Date.now() - 60_000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
  mocks.mockClosePickupCode.mockResolvedValue(undefined);
  mocks.mockDissolve.mockResolvedValue({ success: true });
  mocks.mockExecuteRefund.mockResolvedValue({ success: true, data: { status: 'refunded' } });
});

describe('cancelOrderByOwner — auth and input validation', () => {
  it('rejects unauthenticated callers without touching the database', async () => {
    mocks.mockVerifyAdminSession.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });
    const calls = installDb({ order: orderRow() });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result).toEqual({ success: false, error: 'Unauthorized' });
    expect(calls).toHaveLength(0);
  });

  it('rejects an invalid order id before reading the order', async () => {
    const calls = installDb({ order: orderRow() });

    const result = await cancelOrderByOwner('not-a-uuid', 'Out of stock');

    expect(result).toEqual({ success: false, error: 'Invalid order ID' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['shorter than 3 after trim', '  ab  '],
  ])('rejects a %s reason before reading the order', async (_label, reason) => {
    const calls = installDb({ order: orderRow() });

    const result = await cancelOrderByOwner(ORDER_ID, reason);

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/at least 3 characters/i);
    expect(calls).toHaveLength(0);
  });

  it('rejects a reason longer than 500 characters', async () => {
    const calls = installDb({ order: orderRow() });

    const result = await cancelOrderByOwner(ORDER_ID, 'a'.repeat(501));

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/500/);
    expect(calls).toHaveLength(0);
  });

  it('returns a clear error when the order does not exist', async () => {
    installDb({ order: null, fetchError: { message: 'not found' } });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result).toEqual({ success: false, error: 'Order not found' });
  });
});

describe('cancelOrderByOwner — status and release-window guards', () => {
  it.each(['out_for_delivery', 'delivered', 'cancelled', 'created', null])(
    'refuses to cancel an order in disallowed status %s',
    async (status) => {
      const calls = installDb({
        order: orderRow({ order_status: status, delivered_at: status === 'delivered' ? releasedAt() : null }),
      });

      const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

      expect(result.success).toBe(false);
      expect(ordersUpdates(calls)).toHaveLength(0);
      expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
      expect(mocks.mockClosePickupCode).not.toHaveBeenCalled();
    },
  );

  it('refuses when delivered_at is set even if status looks cancellable', async () => {
    const calls = installDb({ order: orderRow({ order_status: 'ready', delivered_at: releasedAt() }) });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/delivered/i);
    expect(ordersUpdates(calls)).toHaveLength(0);
  });

  it('refuses a confirmed online order still inside the free-cancel window', async () => {
    const calls = installDb({
      order: orderRow({
        order_status: 'confirmed',
        payment_method: 'online',
        created_at: releasedAt(),
        paid_at: insideWindow(),
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result).toEqual({ success: false, error: ORDER_NOT_RELEASED_ERROR });
    expect(ordersUpdates(calls)).toHaveLength(0);
    expect(mocks.mockClosePickupCode).not.toHaveBeenCalled();
    expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
  });

  it('refuses a confirmed COD order inside the window anchored on creation time', async () => {
    const calls = installDb({
      order: orderRow({
        order_status: 'confirmed',
        payment_method: 'cod',
        payment_status: 'pending',
        created_at: insideWindow(),
        paid_at: releasedAt(),
        razorpay_payment_id: null,
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result).toEqual({ success: false, error: ORDER_NOT_RELEASED_ERROR });
    expect(ordersUpdates(calls)).toHaveLength(0);
  });

  it('cancels a confirmed order once the release window has elapsed', async () => {
    const calls = installDb({
      order: orderRow({
        order_status: 'confirmed',
        payment_method: 'online',
        created_at: releasedAt(),
        paid_at: releasedAt(),
      }),
      updated: updatedRow(),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    const update = ordersUpdates(calls)[0];
    expect(update.payload).toEqual(expect.objectContaining({ order_status: 'cancelled', cancelled_by: 'owner' }));
    expect(update.filters).toContainEqual({ method: 'eq', args: ['order_status', 'confirmed'] });
  });

  it('cancels a ready order without requiring the release window', async () => {
    const calls = installDb({
      order: orderRow({
        order_status: 'ready',
        created_at: insideWindow(),
        paid_at: insideWindow(),
      }),
      updated: updatedRow(),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(ordersUpdates(calls)[0].payload).toEqual(
      expect.objectContaining({ order_status: 'cancelled', cancellation_stage: 1 }),
    );
  });
});

describe('cancelOrderByOwner — guarded write and response', () => {
  it('records owner attribution, reason, stage, and refund amount and refreshes both boards', async () => {
    const calls = installDb({ order: orderRow(), updated: updatedRow() });

    const result = await cancelOrderByOwner(ORDER_ID, '  Out of stock  ');

    expect(result).toEqual({
      success: true,
      data: {
        id: ORDER_ID,
        order_status: 'cancelled',
        cancelled_by: 'owner',
        cancellation_stage: 1,
        cancellation_refund_amount: 240,
      },
    });

    const update = ordersUpdates(calls)[0];
    expect(update.payload).toEqual({
      order_status: 'cancelled',
      cancelled_by: 'owner',
      cancel_reason: 'Out of stock',
      delivered_at: null,
      cancellation_stage: 1,
      cancellation_refund_amount: 240,
      payment_status: 'requires_refund',
    });
    expect(update.filters).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['id', ORDER_ID] },
        { method: 'eq', args: ['order_status', 'preparing'] },
        { method: 'is', args: ['rider_id', null] },
      ]),
    );
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
    expect(mocks.mockClosePickupCode).toHaveBeenCalledWith(ORDER_ID, 'cancelled', 'owner');
    expect(mocks.mockRevalidatePath).toHaveBeenCalledWith('/admin/orders');
    expect(mocks.mockRevalidatePath).toHaveBeenCalledWith('/admin/cancelled-orders');
  });

  it('refuses when the guarded update matches zero rows (concurrent status change)', async () => {
    const calls = installDb({
      order: orderRow(),
      updated: null,
      updateError: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/changed concurrently|refresh/i);
    expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
    expect(mocks.mockClosePickupCode).not.toHaveBeenCalled();
    expect(mocks.mockDissolve).not.toHaveBeenCalled();
    expect(ordersUpdates(calls)).toHaveLength(1);
  });

  it('refuses when the guarded update returns no row without a PostgREST error', async () => {
    installDb({ order: orderRow(), updated: null, updateError: null });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/changed concurrently|refresh/i);
    expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
  });

  it('returns the database error when the guarded update fails for another reason', async () => {
    installDb({
      order: orderRow(),
      updated: null,
      updateError: { code: 'XX000', message: 'update failed' },
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result).toEqual({ success: false, error: 'update failed' });
    expect(mocks.mockClosePickupCode).not.toHaveBeenCalled();
  });
});

describe('cancelOrderByOwner — online refunds and COD', () => {
  it('refunds the full online total with no cancellation-fee or delivery retention', async () => {
    const calls = installDb({
      order: orderRow({
        order_status: 'ready',
        rider_id: RIDER_ID,
        total_amount: 240,
      }),
      updated: updatedRow({
        cancellation_stage: 2,
        cancellation_refund_amount: 240,
        payment_status: 'requires_refund',
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Restaurant closed');

    expect(result.success).toBe(true);
    expect(ordersUpdates(calls)[0].payload).toEqual(
      expect.objectContaining({ cancellation_stage: 2, cancellation_refund_amount: 240, payment_status: 'requires_refund' }),
    );
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
  });

  it('rounds a fractional online total to two decimals for the refund entitlement', async () => {
    const calls = installDb({
      order: orderRow({ total_amount: '240.5', razorpay_payment_id: 'pay_frac' }),
      updated: updatedRow({ cancellation_refund_amount: 240.5 }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(ordersUpdates(calls)[0].payload?.cancellation_refund_amount).toBe(240.5);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240.5);
  });

  it('treats an online pending order with a Razorpay payment id as captured and refunds it', async () => {
    const calls = installDb({
      order: orderRow({
        payment_status: 'pending',
        payment_method: 'online',
        razorpay_payment_id: 'pay_late_capture',
        total_amount: 199.99,
      }),
      updated: updatedRow({
        payment_status: 'requires_refund',
        cancellation_refund_amount: 199.99,
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    const update = ordersUpdates(calls)[0];
    expect(update.payload?.payment_status).toBe('requires_refund');
    expect(update.payload?.cancellation_refund_amount).toBe(199.99);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 199.99);
  });

  it('reconciles refund when payment is captured between the read and guarded update', async () => {
    const calls = installDb({
      order: orderRow({
        payment_status: 'pending',
        payment_method: 'online',
        razorpay_payment_id: null,
        total_amount: 240,
      }),
      updated: updatedRow({
        payment_status: 'paid',
        razorpay_payment_id: 'pay_race_capture',
        cancellation_refund_amount: 0,
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cancellation_refund_amount).toBe(240);
    }
    const updates = ordersUpdates(calls);
    expect(updates).toHaveLength(2);
    expect(updates[0].payload).toEqual(
      expect.objectContaining({ cancellation_refund_amount: 0, order_status: 'cancelled' }),
    );
    expect(updates[0].payload).not.toHaveProperty('payment_status');
    expect(updates[1].payload).toEqual({
      payment_status: 'requires_refund',
      cancellation_refund_amount: 240,
    });
    expect(updates[1].filters).toEqual([
      { method: 'eq', args: ['id', ORDER_ID] },
      { method: 'eq', args: ['payment_status', 'paid'] },
    ]);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
  });

  it('reconciles the refund amount when a late capture was already flagged requires_refund', async () => {
    const calls = installDb({
      order: orderRow({
        payment_status: 'pending',
        payment_method: 'online',
        razorpay_payment_id: null,
        total_amount: 240,
      }),
      updated: updatedRow({
        payment_status: 'requires_refund',
        razorpay_payment_id: 'pay_race_flag',
        cancellation_refund_amount: 0,
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(result.success && result.data.cancellation_refund_amount).toBe(240);
    const updates = ordersUpdates(calls);
    expect(updates).toHaveLength(2);
    expect(updates[1].payload).toEqual({ cancellation_refund_amount: 240 });
    expect(updates[1].filters).toEqual([{ method: 'eq', args: ['id', ORDER_ID] }]);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
  });

  it('records no refund for an online pending order with no Razorpay payment id', async () => {
    const calls = installDb({
      order: orderRow({
        payment_status: 'pending',
        payment_method: 'online',
        razorpay_payment_id: null,
      }),
      updated: updatedRow({
        payment_status: 'pending',
        cancellation_refund_amount: 0,
        razorpay_payment_id: null,
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    const update = ordersUpdates(calls)[0];
    expect(update.payload?.cancellation_refund_amount).toBe(0);
    expect(update.payload).not.toHaveProperty('payment_status');
    expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
  });

  it.each(['pending', 'paid'])(
    'records no refund due for a COD cancellation (payment_status %s)',
    async (paymentStatus) => {
      const calls = installDb({
        order: orderRow({
          payment_method: 'cod',
          payment_status: paymentStatus,
          razorpay_payment_id: null,
          total_amount: 240,
        }),
        updated: updatedRow({ payment_status: paymentStatus, cancellation_refund_amount: 0 }),
      });

      const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

      expect(result.success).toBe(true);
      const update = ordersUpdates(calls)[0];
      expect(update.payload?.cancellation_refund_amount).toBe(0);
      expect(update.payload).not.toHaveProperty('payment_status');
      expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
    },
  );

  it.each(['refunded', 'failed'])(
    'records no new refund when the online payment is already in %s state at read time',
    async (paymentStatus) => {
      const calls = installDb({
        order: orderRow({ payment_status: paymentStatus }),
        updated: updatedRow({ payment_status: paymentStatus, cancellation_refund_amount: 0 }),
      });

      const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

      expect(result.success).toBe(true);
      const update = ordersUpdates(calls)[0];
      expect(update.payload?.cancellation_refund_amount).toBe(0);
      expect(update.payload).not.toHaveProperty('payment_status');
      expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
    },
  );

  it('does not execute a refund when the post-update row is already refunded', async () => {
    installDb({
      order: orderRow({ total_amount: 240 }),
      updated: updatedRow({ payment_status: 'refunded', cancellation_refund_amount: 240 }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(mocks.mockExecuteRefund).not.toHaveBeenCalled();
  });

  it('executes the refund when the post-update payment state is refund_processing', async () => {
    installDb({
      order: orderRow({ total_amount: 240 }),
      updated: updatedRow({ payment_status: 'refund_processing', cancellation_refund_amount: 240 }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
  });

  it('flags requires_refund on a late-captured paid row and still executes the refund', async () => {
    const calls = installDb({
      order: orderRow({ total_amount: 240 }),
      updated: updatedRow({ payment_status: 'paid', cancellation_refund_amount: 240 }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    const updates = ordersUpdates(calls);
    expect(updates).toHaveLength(2);
    expect(updates[1].payload).toEqual({ payment_status: 'requires_refund' });
    expect(updates[1].filters).toEqual([
      { method: 'eq', args: ['id', ORDER_ID] },
      { method: 'eq', args: ['payment_status', 'paid'] },
    ]);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
  });

  it('keeps the order cancelled and returns a retry warning when executeRefund fails', async () => {
    mocks.mockExecuteRefund.mockResolvedValueOnce({ success: false, error: 'Razorpay unreachable' });
    const calls = installDb({ order: orderRow({ total_amount: 240 }), updated: updatedRow() });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.warning).toContain('Order cancelled and refund flagged for retry: Razorpay unreachable');
      expect(result.data).toEqual({
        id: ORDER_ID,
        order_status: 'cancelled',
        cancelled_by: 'owner',
        cancellation_stage: 1,
        cancellation_refund_amount: 240,
      });
    }
    expect(ordersUpdates(calls)[0].payload?.order_status).toBe('cancelled');
  });

  it('keeps the order cancelled and warns when executeRefund throws', async () => {
    mocks.mockExecuteRefund.mockRejectedValueOnce(new Error('Razorpay timeout'));
    installDb({ order: orderRow({ total_amount: 240 }), updated: updatedRow() });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    if (result.success) expect(result.warning).toContain('Order cancelled and refund flagged for retry.');
  });

  it('warns to contact support when the late-capture flag write also fails', async () => {
    mocks.mockExecuteRefund.mockResolvedValueOnce({ success: false, error: 'Razorpay unreachable' });
    installDb({
      order: orderRow({ total_amount: 240 }),
      updated: updatedRow({ payment_status: 'paid', cancellation_refund_amount: 240 }),
      flagError: { message: 'flag write failed' },
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.warning).toContain('refund queue could not be updated');
      expect(result.warning).toContain('contact support');
    }
  });
});

describe('cancelOrderByOwner — rider payout preservation and cleanup', () => {
  it('preserves frozen payout fields for an assigned rider and creates no return, OTP, or penalty rows', async () => {
    const calls = installDb({
      order: orderRow({
        order_status: 'ready',
        rider_id: RIDER_ID,
        total_amount: 240,
      }),
      updated: updatedRow({
        cancellation_stage: 2,
        cancellation_refund_amount: 240,
        payment_status: 'requires_refund',
      }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Kitchen closed');

    expect(result.success).toBe(true);
    const update = ordersUpdates(calls)[0];
    expect(update.payload).toEqual({
      order_status: 'cancelled',
      cancelled_by: 'owner',
      cancel_reason: 'Kitchen closed',
      delivered_at: null,
      cancellation_stage: 2,
      cancellation_refund_amount: 240,
      payment_status: 'requires_refund',
    });
    expect(Object.keys(update.payload ?? {}).filter((key) => key.startsWith('rider_'))).toEqual([]);
    expect(update.filters).toContainEqual({ method: 'eq', args: ['rider_id', RIDER_ID] });
    expect(update.filters).not.toContainEqual({ method: 'is', args: ['rider_id', null] });
    expect(calls.filter((c) => c.table !== 'orders')).toEqual([]);
    expect(mocks.mockExecuteRefund).toHaveBeenCalledWith(ORDER_ID, 240);
  });

  it('creates no rider payout or return data for an unassigned order', async () => {
    const calls = installDb({
      order: orderRow({ order_status: 'preparing', rider_id: null }),
      updated: updatedRow({ cancellation_stage: 1 }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    const update = ordersUpdates(calls)[0];
    expect(update.payload?.cancellation_stage).toBe(1);
    expect(Object.keys(update.payload ?? {}).filter((key) => key.startsWith('rider_'))).toEqual([]);
    expect(update.filters).toContainEqual({ method: 'is', args: ['rider_id', null] });
    expect(calls.filter((c) => c.table !== 'orders')).toEqual([]);
  });

  it('closes the pickup code with owner attribution and dissolves a batch', async () => {
    const calls = installDb({
      order: orderRow({ batch_id: BATCH_ID }),
      updated: updatedRow(),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    if (result.success) expect(result.warning).toBeUndefined();
    expect(mocks.mockClosePickupCode).toHaveBeenCalledTimes(1);
    expect(mocks.mockClosePickupCode).toHaveBeenCalledWith(ORDER_ID, 'cancelled', 'owner');
    expect(mocks.mockDissolve).toHaveBeenCalledWith(ORDER_ID, BATCH_ID);
    expect(ordersUpdates(calls)).toHaveLength(1);
  });

  it('dissolves a batch assigned between the initial read and the guarded update', async () => {
    installDb({
      order: orderRow({ batch_id: null }),
      updated: updatedRow({ batch_id: BATCH_ID }),
    });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(mocks.mockDissolve).toHaveBeenCalledWith(ORDER_ID, BATCH_ID);
  });

  it('does not dissolve a batch when the order is not batched', async () => {
    installDb({ order: orderRow({ batch_id: null }), updated: updatedRow() });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    expect(mocks.mockDissolve).not.toHaveBeenCalled();
  });

  it('still cancels with a human warning when batch dissolution fails', async () => {
    mocks.mockDissolve.mockResolvedValueOnce({ success: false, error: 'cancel_order_batch_cleanup_v2: batch already dispatched' });
    const calls = installDb({ order: orderRow({ batch_id: BATCH_ID }), updated: updatedRow() });

    const result = await cancelOrderByOwner(ORDER_ID, 'Out of stock');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.warning).toBeTruthy();
      expect(result.warning).not.toMatch(/cancel_order_batch_cleanup_v2|rider [0-9a-f-]{36}/i);
    }
    expect(ordersUpdates(calls)[0].payload?.order_status).toBe('cancelled');
  });
});
