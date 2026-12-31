import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  checkCronAuth: vi.fn(),
  recordHeartbeat: vi.fn(),
  sweep: vi.fn(),
}));

vi.mock('@/lib/cronAuth', () => ({ checkCronAuth: mocks.checkCronAuth }));
vi.mock('@/lib/cronHeartbeat', () => ({ recordCronHeartbeat: mocks.recordHeartbeat }));
vi.mock('@/lib/batchHoldAlerts', () => ({ runBatchHoldEligibilitySweep: mocks.sweep }));
vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from '@/app/api/cron/batch-hold-eligibility/route';

const URL = 'https://example.com/api/cron/batch-hold-eligibility';

describe('/api/cron/batch-hold-eligibility route (#234)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthorized cron requests', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: false, status: 401, error: 'Unauthorized' });
    const res = await GET(new NextRequest(URL));
    expect(res.status).toBe(401);
    expect(mocks.sweep).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when CRON_SECRET is not configured', async () => {
    mocks.checkCronAuth.mockReturnValue({
      ok: false,
      status: 503,
      error: 'CRON_SECRET is not configured',
    });
    const res = await GET(new NextRequest(URL));
    expect(res.status).toBe(503);
    expect(mocks.sweep).not.toHaveBeenCalled();
    expect(mocks.recordHeartbeat).not.toHaveBeenCalled();
  });

  it('runs the sweep, returns the summary and records an ok heartbeat', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true, status: 200 });
    const summary = {
      expiredResolved: 1,
      ridersChecked: 3,
      eligible: 1,
      alertsSent: 1,
      deduped: 1,
      errors: 0,
    };
    mocks.sweep.mockResolvedValue(summary);
    const res = await GET(new NextRequest(URL));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(summary);
    expect(mocks.sweep).toHaveBeenCalledTimes(1);
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith('batch-hold-eligibility', 'ok', summary);
  });

  it('records an error heartbeat when the sweep reported errors with nothing done', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true, status: 200 });
    const summary = {
      expiredResolved: 0,
      ridersChecked: 0,
      eligible: 0,
      alertsSent: 0,
      deduped: 0,
      errors: 1,
    };
    mocks.sweep.mockResolvedValue(summary);
    const res = await GET(new NextRequest(URL));
    expect(res.status).toBe(200);
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith('batch-hold-eligibility', 'error', summary);
  });

  it('keeps the heartbeat ok when some work succeeded alongside a partial error', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true, status: 200 });
    const summary = {
      expiredResolved: 2,
      ridersChecked: 1,
      eligible: 0,
      alertsSent: 0,
      deduped: 0,
      errors: 1,
    };
    mocks.sweep.mockResolvedValue(summary);
    const res = await GET(new NextRequest(URL));
    expect(res.status).toBe(200);
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith('batch-hold-eligibility', 'ok', summary);
  });

  it('returns 500 and records an error heartbeat on a thrown sweep', async () => {
    mocks.checkCronAuth.mockReturnValue({ ok: true, status: 200 });
    mocks.sweep.mockRejectedValue(new Error('db down'));
    const res = await GET(new NextRequest(URL));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal Server Error' });
    expect(mocks.recordHeartbeat).toHaveBeenCalledWith(
      'batch-hold-eligibility',
      'error',
      'db down',
    );
  });
});
