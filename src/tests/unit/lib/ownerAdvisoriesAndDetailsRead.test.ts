// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  mintPickupCode: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from },
}));

vi.mock('@/lib/validation', () => ({
  getRestoCoordinates: vi.fn(() => ({ lat: 24.79, lng: 85.01 })),
  isValidUUID: (id: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
}));

vi.mock('@/lib/pickupCode', () => ({
  mintPickupCode: mocks.mintPickupCode,
}));

import { readPendingReturnOrderIds } from '@/lib/ownerAdvisoriesRead';
import {
  readOrderPickupCode,
  readRiderInfoById,
} from '@/lib/ownerOrderDetailsRead';
import { encryptPickupOtp } from '@/lib/pickupOtp';

const ORDER_A = '11111111-2222-4333-8444-555555555555';
const RIDER_1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('ownerAdvisoriesRead & ownerOrderDetailsRead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PICKUP_OTP_SECRET = 'test_pickup_otp_secret_32_bytes_long!';
  });

  it('readPendingReturnOrderIds returns pending order ids', async () => {
    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => Promise.resolve({ data: [{ order_id: ORDER_A }], error: null }),
      }),
    });

    const res = await readPendingReturnOrderIds();
    expect(res).toEqual({ success: true, data: [ORDER_A] });
  });

  it('readOrderPickupCode validates UUID and decrypts active pickup code', async () => {
    expect(await readOrderPickupCode('bad-id')).toEqual({
      success: false,
      error: 'Invalid order ID',
    });

    const enc = encryptPickupOtp('4821');
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { order_status: 'ready', restaurant_id: 'r-1' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'order_pickup_codes') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: { code_enc: enc, closed_at: null },
                  error: null,
                }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const res = await readOrderPickupCode(ORDER_A);
    expect(res).toEqual({ success: true, data: { code: '4821' } });
  });

  it('readRiderInfoById validates UUID and returns rider info or null', async () => {
    expect(await readRiderInfoById('not-a-uuid')).toBeNull();
    expect(mocks.from).not.toHaveBeenCalled();

    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => ({
          single: () =>
            Promise.resolve({
              data: { name: 'Asha', phone: '9876543210', is_online: true },
              error: null,
            }),
        }),
      }),
    });

    const info = await readRiderInfoById(RIDER_1);
    expect(info).toEqual({ name: 'Asha', phone: '9876543210', is_online: true });
  });
});
