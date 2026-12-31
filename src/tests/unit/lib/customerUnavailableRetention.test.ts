import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  storageFrom: vi.fn(),
  remove: vi.fn(),
  from: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from: mocks.from,
    storage: { from: mocks.storageFrom },
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { purgeExpiredCustomerUnavailableEvidence } from '@/lib/customerUnavailableRetention';

describe('purgeExpiredCustomerUnavailableEvidence (#240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.storageFrom.mockReturnValue({ remove: mocks.remove });
    mocks.update.mockReturnValue({
      eq: () => ({ is: () => ({ not: () => Promise.resolve({ error: null }) }) }),
    });
    mocks.from.mockReturnValue({ update: mocks.update });
  });

  it('deletes expired objects and clears the DB reference while keeping rows', async () => {
    mocks.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_expired_customer_unavailable_evidence') {
        return {
          data: [
            {
              case_id: 'case-1',
              order_id: 'order-1',
              evidence_object_path: 'customer-unavailable/order-1/case-1/evidence.jpg',
              resolved_at: '2026-12-01T00:00:00.000Z',
              dispute_closed_at: null,
            },
          ],
          error: null,
        };
      }
      if (fn === 'mark_customer_unavailable_evidence_purged') {
        return { data: [{ purged: true }], error: null };
      }
      return { data: null, error: null };
    });
    mocks.remove.mockResolvedValue({ data: [], error: null });

    const summary = await purgeExpiredCustomerUnavailableEvidence(50);

    expect(summary).toEqual({ listed: 1, purged: 1, skipped: 0, failed: 0 });
    expect(mocks.storageFrom).toHaveBeenCalledWith('customer-unavailable-evidence');
    expect(mocks.remove).toHaveBeenCalledWith([
      'customer-unavailable/order-1/case-1/evidence.jpg',
    ]);
    expect(mocks.rpc).toHaveBeenCalledWith('mark_customer_unavailable_evidence_purged', {
      p_case_id: 'case-1',
      p_expected_path: 'customer-unavailable/order-1/case-1/evidence.jpg',
    });
  });

  it('treats an already-missing storage object as success and still clears the reference', async () => {
    mocks.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_expired_customer_unavailable_evidence') {
        return {
          data: [
            {
              case_id: 'case-missing',
              order_id: 'order-1',
              evidence_object_path: 'customer-unavailable/order-1/case-missing/evidence.jpg',
              resolved_at: '2026-12-01T00:00:00.000Z',
              dispute_closed_at: null,
            },
          ],
          error: null,
        };
      }
      return { data: [{ purged: true }], error: null };
    });
    mocks.remove.mockResolvedValue({
      data: null,
      error: { status: 404, message: 'Object not found' },
    });

    const summary = await purgeExpiredCustomerUnavailableEvidence(50);
    expect(summary.purged).toBe(1);
    expect(mocks.rpc).toHaveBeenCalledWith('mark_customer_unavailable_evidence_purged', {
      p_case_id: 'case-missing',
      p_expected_path: 'customer-unavailable/order-1/case-missing/evidence.jpg',
    });
  });

  it('restores the DB reference when storage deletion fails after marking', async () => {
    mocks.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_expired_customer_unavailable_evidence') {
        return {
          data: [
            {
              case_id: 'case-err',
              order_id: 'order-1',
              evidence_object_path: 'customer-unavailable/order-1/case-err/evidence.jpg',
              resolved_at: '2026-12-01T00:00:00.000Z',
              dispute_closed_at: null,
            },
          ],
          error: null,
        };
      }
      return { data: [{ purged: true }], error: null };
    });
    mocks.remove.mockResolvedValue({
      data: null,
      error: { status: 500, message: 'storage unavailable' },
    });

    const summary = await purgeExpiredCustomerUnavailableEvidence(50);
    expect(summary).toEqual({ listed: 1, purged: 0, skipped: 0, failed: 1 });
    expect(mocks.rpc).toHaveBeenCalledWith('mark_customer_unavailable_evidence_purged', {
      p_case_id: 'case-err',
      p_expected_path: 'customer-unavailable/order-1/case-err/evidence.jpg',
    });
    expect(mocks.from).toHaveBeenCalledWith('customer_unavailable_cases');
    expect(mocks.update).toHaveBeenCalledWith({
      evidence_object_path: 'customer-unavailable/order-1/case-err/evidence.jpg',
      evidence_purged_at: null,
      updated_at: expect.any(String),
    });
  });

  it('does not count a dispute-opened race as purged and is idempotent on rerun', async () => {
    let listed = [
      {
        case_id: 'case-dispute',
        order_id: 'order-1',
        evidence_object_path: 'customer-unavailable/order-1/case-dispute/evidence.jpg',
        resolved_at: '2026-12-01T00:00:00.000Z',
        dispute_closed_at: null,
      },
    ];
    mocks.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_expired_customer_unavailable_evidence') {
        return { data: listed, error: null };
      }
      if (fn === 'mark_customer_unavailable_evidence_purged') {
        return { data: [{ purged: false }], error: null };
      }
      return { data: null, error: null };
    });
    mocks.remove.mockResolvedValue({ data: [], error: null });

    const first = await purgeExpiredCustomerUnavailableEvidence(50);
    expect(first).toEqual({ listed: 1, purged: 0, skipped: 1, failed: 0 });
    expect(mocks.remove).not.toHaveBeenCalled();

    listed = [];
    const second = await purgeExpiredCustomerUnavailableEvidence(50);
    expect(second).toEqual({ listed: 0, purged: 0, skipped: 0, failed: 0 });
  });

  it('throws when the eligibility listing fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'db down' } });
    await expect(purgeExpiredCustomerUnavailableEvidence()).rejects.toThrow('db down');
  });
});
