import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  storageFrom: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  createSignedUrl: vi.fn(),
  verifyRiderToken: vi.fn(),
  verifyAdminSession: vi.fn(),
  ensureReturnOtp: vi.fn(),
  executeRefund: vi.fn(),
  dissolveBatchForOrder: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from: mocks.from,
    storage: { from: mocks.storageFrom },
  },
}));
vi.mock('@/lib/auth', () => ({
  verifyRiderToken: mocks.verifyRiderToken,
  verifyAdminSession: mocks.verifyAdminSession,
}));
vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/orderSettings', () => ({ loadCancellationFee: vi.fn(async () => 20) }));
vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn(async () => ({ flatUpTo2Km: 20, perKmAbove2: 12 })),
}));
vi.mock('@/lib/riderPayout', () => ({ calculateRiderPayout: vi.fn(() => 30) }));
vi.mock('@/lib/otpIssuer', () => ({ ensureReturnOtp: mocks.ensureReturnOtp }));
vi.mock('@/lib/refundExecution', () => ({ executeRefund: mocks.executeRefund }));
vi.mock('@/lib/batchDissolution', () => ({ dissolveBatchForOrder: mocks.dissolveBatchForOrder }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('next/server', () => ({ after: vi.fn() }));

import { after } from 'next/server';
import {
  closeCustomerUnavailableDispute,
  declareCustomerUnavailable,
  getCustomerUnavailableCaseReview,
  openCustomerUnavailableDispute,
  recordCustomerArrival,
  recordCustomerCallAttempt,
  startCustomerUnavailableWait,
  uploadCustomerUnavailableEvidence,
} from '@/app/actions/customerUnavailableActions';

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const RIDER_ID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const TOKEN = 'token';

function chainResult(result: { data?: unknown; error?: unknown }) {
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.eq = () => chain;
  chain.in = () => chain;
  chain.order = () => chain;
  chain.limit = () => chain;
  chain.maybeSingle = () => Promise.resolve(result);
  chain.single = () => Promise.resolve(result);
  chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

const declaredRow = {
  result: 'declared',
  reason: null,
  order_id: ORDER_ID,
  case_id: 'case-1',
  declared_at: '2026-12-31T10:08:00.000Z',
  refund_amount: 440,
  payment_method: 'online',
  payment_status: 'requires_refund',
  cancelled_by: 'customer_unreachable',
  cancellation_stage: 3,
  return_id: 'ret-1',
  return_leg_earning: 30,
  rider_earning: 40,
  rider_base_pay: 40,
  rider_return_pay: 0,
  rider_peak_pay: 0,
  batch_id: null,
  should_refund: true,
  should_dissolve_batch: false,
};

describe('customerUnavailableActions (#237-#241) unit refusals/idempotency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyRiderToken.mockResolvedValue({
      success: true,
      session: { id: RIDER_ID, name: 'R', phone: '9999999999' },
    });
    mocks.verifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
    mocks.storageFrom.mockReturnValue({
      upload: mocks.upload,
      remove: mocks.remove,
      createSignedUrl: mocks.createSignedUrl,
    });
    mocks.ensureReturnOtp.mockResolvedValue({ success: true });
    mocks.executeRefund.mockResolvedValue({ success: true });
    mocks.dissolveBatchForOrder.mockResolvedValue({ success: true });
    mocks.rpc.mockResolvedValue({ data: [declaredRow], error: null });
    // default order read for declare action
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return chainResult({ data: { distance_km: 2.5 }, error: null });
      return chainResult({ data: null, error: null });
    });
  });

  it('refuses invalid ids and mismatched rider sessions before calling the DB', async () => {
    expect(await recordCustomerArrival(TOKEN, 'bad', RIDER_ID)).toEqual({
      success: false,
      error: 'Invalid order ID',
    });
    mocks.verifyRiderToken.mockResolvedValueOnce({
      success: true,
      session: { id: 'other-rider', name: 'X', phone: '1' },
    });
    expect(await recordCustomerCallAttempt(TOKEN, ORDER_ID, RIDER_ID)).toEqual({
      success: false,
      error: 'Unauthorized: rider session does not match',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('maps arrival and call refusal reasons to friendly errors', async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: [{ result: 'refused', reason: 'outside_tolerance' }],
      error: null,
    });
    const arrival = await recordCustomerArrival(TOKEN, ORDER_ID, RIDER_ID);
    expect(arrival.success).toBe(false);
    expect(arrival.reason).toBe('outside_tolerance');
    expect(arrival.error).toMatch(/not at the customer location/i);

    mocks.rpc.mockResolvedValueOnce({
      data: [{ result: 'refused', reason: 'arrival_required' }],
      error: null,
    });
    const wait = await startCustomerUnavailableWait(TOKEN, ORDER_ID, RIDER_ID);
    expect(wait.success).toBe(false);
    expect(wait.reason).toBe('arrival_required');
    expect(wait.error).toMatch(/record arrival/i);
  });

  it('schedules the urgent alert worker kick only when a new wait starts', async () => {
    const afterMock = vi.mocked(after);
    mocks.rpc.mockResolvedValueOnce({
      data: [
        {
          result: 'started',
          case_id: 'case-1',
          status: 'active',
          wait_started_at: '2026-12-31T10:00:00.000Z',
          wait_expires_at: '2026-12-31T10:07:00.000Z',
        },
      ],
      error: null,
    });
    const started = await startCustomerUnavailableWait(TOKEN, ORDER_ID, RIDER_ID);
    expect(started.success).toBe(true);
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(typeof afterMock.mock.calls[0][0]).toBe('function');

    afterMock.mockClear();
    mocks.rpc.mockResolvedValueOnce({
      data: [
        {
          result: 'existing',
          case_id: 'case-1',
          status: 'active',
          wait_started_at: '2026-12-31T10:00:00.000Z',
          wait_expires_at: '2026-12-31T10:07:00.000Z',
        },
      ],
      error: null,
    });
    await startCustomerUnavailableWait(TOKEN, ORDER_ID, RIDER_ID);
    expect(afterMock).not.toHaveBeenCalled();
  });

  it('returns an existing wait as-is without restarting it', async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: [
        {
          result: 'existing',
          case_id: 'case-1',
          status: 'active',
          wait_started_at: '2026-12-31T10:00:00.000Z',
          wait_expires_at: '2026-12-31T10:07:00.000Z',
        },
      ],
      error: null,
    });
    const res = await startCustomerUnavailableWait(TOKEN, ORDER_ID, RIDER_ID);
    expect(res.success).toBe(true);
    expect(res.data?.existing).toBe(true);
    expect(res.data?.waitExpiresAt).toBe('2026-12-31T10:07:00.000Z');
  });

  it('validates evidence type/size before storage upload', async () => {
    const fd = new FormData();
    fd.set('sessionToken', TOKEN);
    fd.set('orderId', ORDER_ID);
    fd.set('riderId', RIDER_ID);
    fd.set('file', new File([new Uint8Array([1, 2, 3])], 'x.txt', { type: 'text/plain' }));
    const res = await uploadCustomerUnavailableEvidence(fd);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/invalid file type/i);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('declares, runs the existing handback/refund chain, and returns saved result on retry without double refund', async () => {
    const res = await declareCustomerUnavailable(TOKEN, ORDER_ID, RIDER_ID);
    expect(res.success, res.success ? '' : res.error).toBe(true);
    expect(res.data?.refundAmount).toBe(440);
    expect(res.data?.alreadyDeclared).toBe(false);
    expect(mocks.rpc).toHaveBeenCalledWith('declare_customer_unavailable', {
      p_order_id: ORDER_ID,
      p_rider_id: RIDER_ID,
      p_cancellation_fee: 20,
      p_return_leg_earning: 30,
    });
    expect(mocks.ensureReturnOtp).toHaveBeenCalledWith(ORDER_ID);
    expect(mocks.executeRefund).toHaveBeenCalledWith(ORDER_ID, 440);

    mocks.rpc.mockResolvedValueOnce({
      data: [
        {
          ...declaredRow,
          result: 'already_declared',
          should_refund: false,
          payment_status: 'refunded',
        },
      ],
      error: null,
    });
    mocks.ensureReturnOtp.mockClear();
    mocks.executeRefund.mockClear();
    const retry = await declareCustomerUnavailable(TOKEN, ORDER_ID, RIDER_ID);
    expect(retry.success).toBe(true);
    expect(retry.data?.alreadyDeclared).toBe(true);
    expect(mocks.executeRefund).not.toHaveBeenCalled();
    expect(mocks.ensureReturnOtp).not.toHaveBeenCalled();
  });

  it('retries an owed refund when a repeated declaration still requires refund', async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: [
        {
          ...declaredRow,
          result: 'already_declared',
          should_refund: false,
          payment_status: 'requires_refund',
        },
      ],
      error: null,
    });
    const retry = await declareCustomerUnavailable(TOKEN, ORDER_ID, RIDER_ID);
    expect(retry.success, retry.success ? '' : retry.error).toBe(true);
    expect(retry.data?.alreadyDeclared).toBe(true);
    expect(mocks.executeRefund).toHaveBeenCalledWith(ORDER_ID, 440);
    expect(mocks.ensureReturnOtp).not.toHaveBeenCalled();
  });

  it('surfaces a refund warning when declaration succeeded but refund execution failed', async () => {
    mocks.executeRefund.mockResolvedValueOnce({ success: false, error: 'provider down' });
    const res = await declareCustomerUnavailable(TOKEN, ORDER_ID, RIDER_ID);
    expect(res.success).toBe(true);
    expect(res.warning).toMatch(/provider down/);
  });

  it('maps declaration refusals and keeps delivery retryable', async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: [{ result: 'refused', reason: 'evidence_required' }],
      error: null,
    });
    const res = await declareCustomerUnavailable(TOKEN, ORDER_ID, RIDER_ID);
    expect(res.success).toBe(false);
    expect(res.reason).toBe('evidence_required');
    expect(res.error).toMatch(/screenshot/i);
    expect(mocks.executeRefund).not.toHaveBeenCalled();
  });

  it('requires admin auth for case review and dispute actions', async () => {
    mocks.verifyAdminSession.mockResolvedValue({ success: false, error: 'Unauthorized' });
    expect(await getCustomerUnavailableCaseReview(ORDER_ID)).toEqual({
      success: false,
      error: 'Unauthorized',
    });
    expect(await openCustomerUnavailableDispute(ORDER_ID)).toEqual({
      success: false,
      error: 'Unauthorized',
    });
    expect(await closeCustomerUnavailableDispute(ORDER_ID)).toEqual({
      success: false,
      error: 'Unauthorized',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
