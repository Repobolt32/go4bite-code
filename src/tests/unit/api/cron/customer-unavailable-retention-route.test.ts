import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  checkCronAuth: vi.fn(),
  recordHeartbeat: vi.fn(),
  purge: vi.fn(),
}));

vi.mock('@/lib/cronAuth', () => ({ checkCronAuth: mocks.checkCronAuth }));
vi.mock('@/lib/cronHeartbeat', () => ({ recordCronHeartbeat: mocks.recordHeartbeat }));
vi.mock('@/lib/customerUnavailableRetention', () => ({
  purgeExpiredCustomerUnavailableEvidence: mocks.purge,
}));
vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from '@/app/api/cron/customer-unavailable-retention/route';

describe('/api/cron/customer-unavailable-retention route (#240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthorized cron requests', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: false, status: 401, error: 'Unauthorized' });
    const res = await GET(new NextRequest('https://example.com/api/cron/customer-unavailable-retention'));
    expect(res.status).toBe(401);
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it('returns 503 when CRON_SECRET is not configured', async () => {
    mocks.checkCronAuth.mockReturnValue({
      ok: false,
      status: 503,
      error: 'CRON_SECRET not configured',
    });
    const res = await GET(new NextRequest('https://example.com/api/cron/customer-unavailable-retention'));
    expect(res.status).toBe(503);
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it('runs the purge and records an ok heartbeat', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true });
    const summary = { listed: 2, purged: 2, skipped: 0, failed: 0 };
    mocks.purge.mockResolvedValue(summary);
    const res = await GET(new NextRequest('https://example.com/api/cron/customer-unavailable-retention'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(summary);
    expect(mocks.purge).toHaveBeenCalledWith(50);
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith(
      'customer-unavailable-retention',
      'ok',
      summary,
    );
  });

  it('records an error heartbeat when every listed item fails', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true });
    const summary = { listed: 1, purged: 0, skipped: 0, failed: 1 };
    mocks.purge.mockResolvedValue(summary);
    const res = await GET(new NextRequest('https://example.com/api/cron/customer-unavailable-retention'));
    expect(res.status).toBe(200);
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith(
      'customer-unavailable-retention',
      'error',
      summary,
    );
  });

  it('returns 500 and records error on thrown failure', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true });
    mocks.purge.mockRejectedValue(new Error('db down'));
    const res = await GET(new NextRequest('https://example.com/api/cron/customer-unavailable-retention'));
    expect(res.status).toBe(500);
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith(
      'customer-unavailable-retention',
      'error',
      'db down',
    );
  });
});
