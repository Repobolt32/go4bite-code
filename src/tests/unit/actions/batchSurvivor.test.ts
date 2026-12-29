import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockVerifyAdminSession: vi.fn(),
  mockDissolveBatchForOrder: vi.fn(),
}));

vi.mock('@/lib/batchDissolution', () => ({
  dissolveBatchForOrder: mocks.mockDissolveBatchForOrder,
}));

const ownerMocks = vi.hoisted(() => ({
  mockInitiateRefund: vi.fn().mockResolvedValue({ success: true }),
}));

const otpMocks = vi.hoisted(() => ({
  mockEnsureReturnOtp: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  initiateRefund: ownerMocks.mockInitiateRefund,
}));

vi.mock('@/lib/otpIssuer', () => ({
  ensureReturnOtp: otpMocks.mockEnsureReturnOtp,
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn().mockResolvedValue({ flatUpTo2Km: 20, perKmAbove2: 12 }),
}));

vi.mock('@/lib/pickupCode', () => ({
  closePickupCode: vi.fn().mockResolvedValue(undefined),
  mintPickupCode: vi.fn().mockResolvedValue('123456'),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: mocks.mockFrom,
  },
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

import { updateOrderStatus, deleteOrder } from '@/app/actions/adminActions';

const VALID_ORDER = 'a1b2c3d4-e5f6-7890-1234-567890abcdef';
const BATCH_ID = 'c3d4e5f6-a7b8-9012-3456-7890abcdef12';

// The stage-aware cancel path reads restaurant_profile (GST settings) and
// restaurant_settings (cancellation_fee) between the order fetch and the guarded update.
const profileStub = {
  select: () => ({
    eq: () => ({ maybeSingle: () => Promise.resolve({ data: { tax_enabled: false, gst_rate: 0 }, error: null }) }),
  }),
};
const settingsStub = {
  select: () => ({
    eq: () => ({ maybeSingle: () => Promise.resolve({ data: { cancellation_fee: 0 }, error: null }) }),
  }),
};

function fetchOrderChain(order: unknown) {
  return {
    select: () => ({
      eq: () => ({ single: () => Promise.resolve({ data: order, error: null }) }),
    }),
  };
}

function guardedUpdateChain(updatedRow: Record<string, unknown> = { id: VALID_ORDER, payment_status: 'pending' }) {
  return {
    update: () => ({
      eq: () => ({
        eq: () => ({
          select: (columns?: string) => {
            const projection = typeof columns === 'string' ? columns : '';
            const row: Record<string, unknown> = { ...updatedRow };
            if (!projection.split(',').map((c) => c.trim()).includes('batch_id')) {
              delete row.batch_id;
            }
            return {
              single: () => Promise.resolve({ data: row, error: null }),
            };
          },
        }),
      }),
    }),
  };
}

function softDeleteChain() {
  return {
    update: () => ({ eq: () => ({ is: () => Promise.resolve({ error: null }) }) }),
  };
}

describe('HUNT-006 — batched order cancel/delete goes through dissolve_batch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true });
    mocks.mockDissolveBatchForOrder.mockResolvedValue({ success: true });
  });

  function arrangeCancel(order: Record<string, unknown>, updatedRow?: Record<string, unknown>) {
    let ordersCall = 0;
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'restaurant_profile') return profileStub;
      if (table === 'restaurant_settings') return settingsStub;
      if (table === 'orders') {
        ordersCall++;
        return ordersCall === 1
          ? fetchOrderChain(order)
          : updatedRow
            ? guardedUpdateChain(updatedRow)
            : guardedUpdateChain();
      }
      throw new Error(`unexpected table ${table}`);
    });
  }

  it('cancel: delegates the batched order to dissolveBatchForOrder', async () => {
    arrangeCancel({
      order_status: 'ready',
      payment_status: 'pending',
      payment_method: 'cod',
      batch_id: BATCH_ID,
      rider_id: null,
    });

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result.success).toBe(true);
    expect(mocks.mockDissolveBatchForOrder).toHaveBeenCalledWith(VALID_ORDER, BATCH_ID);
    expect(mocks.mockFrom).not.toHaveBeenCalledWith('batches');
  });

  it('cancel: leaves unbatched orders alone', async () => {
    arrangeCancel({
      order_status: 'ready',
      payment_status: 'pending',
      payment_method: 'cod',
      batch_id: null,
      rider_id: null,
    });

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result.success).toBe(true);
    expect(mocks.mockDissolveBatchForOrder).not.toHaveBeenCalled();
  });

  it('cancel: releases the batch attached by the guarded update when acceptance raced the cancel', async () => {
    arrangeCancel(
      {
        order_status: 'ready',
        payment_status: 'pending',
        payment_method: 'cod',
        batch_id: null,
        rider_id: null,
      },
      { id: VALID_ORDER, payment_status: 'pending', batch_id: BATCH_ID },
    );

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result.success).toBe(true);
    expect(mocks.mockDissolveBatchForOrder).toHaveBeenCalledWith(VALID_ORDER, BATCH_ID);
  });

  it('cancel: reports a failed dissolution as a warning without hiding the cancel', async () => {
    arrangeCancel({
      order_status: 'ready',
      payment_status: 'pending',
      payment_method: 'cod',
      batch_id: BATCH_ID,
      rider_id: null,
    });
    mocks.mockDissolveBatchForOrder.mockResolvedValueOnce({
      success: false,
      error: 'Could not release the other stop from this batch.',
    });

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/other stop in its batch could not be released/i);
    expect(result.warning).not.toMatch(/dissolve_batch|Could not release the other stop/);
  });

  it('cancel: still flags and initiates a refund when batch cleanup refuses', async () => {
    const updates: Array<{ payload: unknown; filters: unknown[] }> = [];
    let ordersCall = 0;
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'restaurant_profile') return profileStub;
      if (table === 'restaurant_settings') return settingsStub;
      if (table === 'orders') {
        ordersCall++;
        if (ordersCall === 1) {
          return fetchOrderChain({
            order_status: 'ready',
            payment_status: 'paid',
            payment_method: 'online',
            batch_id: BATCH_ID,
            rider_id: null,
            total_amount: 240,
            items: [{ price: 200, quantity: 1 }],
            delivery_fee: 40,
            discount_amount: 0,
            restaurant_id: 'r1',
            created_at: '2026-01-01T00:00:00.000Z',
          });
        }
        if (ordersCall === 2) {
          return guardedUpdateChain({ id: VALID_ORDER, payment_status: 'paid', batch_id: BATCH_ID });
        }
        return {
          update: (payload: unknown) => {
            const record = { payload, filters: [] as unknown[] };
            updates.push(record);
            return {
              eq: (column: string, value: unknown) => {
                record.filters.push([column, value]);
                return {
                  eq: (column2: string, value2: unknown) => {
                    record.filters.push([column2, value2]);
                    return Promise.resolve({ error: null });
                  },
                };
              },
            };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
    mocks.mockDissolveBatchForOrder.mockResolvedValueOnce({
      success: false,
      error: 'stale_offer',
    });

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/other stop in its batch could not be released/i);
    expect(updates).toContainEqual({
      payload: { payment_status: 'requires_refund' },
      filters: [['id', VALID_ORDER], ['payment_status', 'paid']],
    });
    expect(ownerMocks.mockInitiateRefund).toHaveBeenCalledWith(VALID_ORDER, expect.any(Number));
  });

  it('cancel: still creates the stage-3 return record and OTP when batch cleanup refuses', async () => {
    let inserted: Record<string, unknown> | null = null;
    let ordersCall = 0;
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'restaurant_profile') return profileStub;
      if (table === 'restaurant_settings') return settingsStub;
      if (table === 'orders') {
        ordersCall++;
        if (ordersCall === 1) {
          return fetchOrderChain({
            order_status: 'out_for_delivery',
            payment_status: 'paid',
            payment_method: 'online',
            batch_id: BATCH_ID,
            rider_id: 'r1',
            total_amount: 240,
            items: [{ price: 200, quantity: 1 }],
            delivery_fee: 40,
            discount_amount: 0,
            restaurant_id: 'rest1',
            distance_km: 3,
            created_at: '2026-01-01T00:00:00.000Z',
          });
        }
        if (ordersCall === 2) {
          return guardedUpdateChain({ id: VALID_ORDER, payment_status: 'paid', batch_id: BATCH_ID });
        }
        return {
          update: () => ({
            eq: () => ({ eq: () => Promise.resolve({ error: null }) }),
          }),
        };
      }
      if (table === 'order_returns') {
        return {
          insert: (payload: Record<string, unknown>) => {
            inserted = payload;
            return Promise.resolve({ error: null });
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
    mocks.mockDissolveBatchForOrder.mockResolvedValueOnce({
      success: false,
      error: 'invalid_payout',
    });

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/other stop in its batch could not be released/i);
    expect(inserted).toEqual(expect.objectContaining({
      order_id: VALID_ORDER,
      rider_id: 'r1',
      batch_id: BATCH_ID,
      status: 'pending',
      restaurant_id: 'rest1',
    }));
    expect(ownerMocks.mockInitiateRefund).toHaveBeenCalledWith(VALID_ORDER, expect.any(Number));
    expect(otpMocks.mockEnsureReturnOtp).toHaveBeenCalledWith(VALID_ORDER);
  });

  it('cancel retry: already cancelled order does not rerun batch cleanup, refund, or return creation', async () => {
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') {
        return fetchOrderChain({
          order_status: 'cancelled',
          payment_status: 'paid',
          payment_method: 'online',
          batch_id: BATCH_ID,
          rider_id: 'r1',
          total_amount: 240,
        });
      }
      throw new Error(`unexpected table ${table}`);
    });

    const result = await updateOrderStatus(VALID_ORDER, 'cancelled');

    expect(result).toEqual({ success: true });
    expect(mocks.mockDissolveBatchForOrder).not.toHaveBeenCalled();
    expect(ownerMocks.mockInitiateRefund).not.toHaveBeenCalled();
    expect(mocks.mockFrom).not.toHaveBeenCalledWith('order_returns');
    expect(otpMocks.mockEnsureReturnOtp).not.toHaveBeenCalled();
  });

  it('deleteOrder: delegates the batched soft-deleted order to dissolveBatchForOrder', async () => {
    let ordersCall = 0;
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCall++;
        return ordersCall === 1
          ? fetchOrderChain({ order_status: 'cancelled', batch_id: BATCH_ID })
          : softDeleteChain();
      }
      throw new Error(`unexpected table ${table}`);
    });

    const result = await deleteOrder(VALID_ORDER);

    expect(result.success).toBe(true);
    expect(mocks.mockDissolveBatchForOrder).toHaveBeenCalledWith(VALID_ORDER, BATCH_ID);
  });

  it('deleteOrder: surfaces a failed dissolution after the soft delete', async () => {
    let ordersCall = 0;
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCall++;
        return ordersCall === 1
          ? fetchOrderChain({ order_status: 'cancelled', batch_id: BATCH_ID })
          : softDeleteChain();
      }
      throw new Error(`unexpected table ${table}`);
    });
    mocks.mockDissolveBatchForOrder.mockResolvedValueOnce({
      success: false,
      error: 'Could not release the other stop from this batch.',
    });

    const result = await deleteOrder(VALID_ORDER);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Order deleted, but batch cleanup failed/);
  });

  it('deleteOrder: leaves unbatched orders alone', async () => {
    let ordersCall = 0;
    mocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCall++;
        return ordersCall === 1
          ? fetchOrderChain({ order_status: 'delivered', batch_id: null })
          : softDeleteChain();
      }
      throw new Error(`unexpected table ${table}`);
    });

    const result = await deleteOrder(VALID_ORDER);

    expect(result.success).toBe(true);
    expect(mocks.mockDissolveBatchForOrder).not.toHaveBeenCalled();
  });
});
