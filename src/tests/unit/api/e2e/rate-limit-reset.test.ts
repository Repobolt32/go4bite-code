import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  mockReset: vi.fn(),
  mockDeleteThrottle: vi.fn(),
  mockRevalidateTag: vi.fn(),
}));

vi.mock('@/lib/rateLimit', () => ({
  resetRateLimits: mocks.mockReset,
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: () => ({ delete: () => ({ neq: mocks.mockDeleteThrottle }) }),
  },
}));

vi.mock('next/cache', () => ({
  revalidateTag: mocks.mockRevalidateTag,
}));

import { POST } from '@/app/api/e2e/rate-limit-reset/route';

const SECRET = 'test-e2e-secret';

function resetRequest(secret?: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/e2e/rate-limit-reset', {
    method: 'POST',
    headers: secret === undefined ? undefined : { 'x-e2e-verification': secret },
  });
}

describe('/api/e2e/rate-limit-reset route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockDeleteThrottle.mockResolvedValue({ error: null });
    vi.stubEnv('E2E_MODE', 'true');
    vi.stubEnv('E2E_ALLOWED', 'true');
    vi.stubEnv('E2E_VERIFICATION_SECRET', SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 404 when E2E_MODE is off', async () => {
    vi.stubEnv('E2E_MODE', 'false');
    const res = await POST(resetRequest(SECRET));
    expect(res.status).toBe(404);
    expect(mocks.mockReset).not.toHaveBeenCalled();
  });

  it('returns 404 when E2E_ALLOWED is off', async () => {
    vi.stubEnv('E2E_ALLOWED', 'false');
    const res = await POST(resetRequest(SECRET));
    expect(res.status).toBe(404);
    expect(mocks.mockReset).not.toHaveBeenCalled();
  });

  it('returns 404 without the verification header', async () => {
    const res = await POST(resetRequest());
    expect(res.status).toBe(404);
    expect(mocks.mockReset).not.toHaveBeenCalled();
  });

  it('returns 404 for a wrong verification header', async () => {
    const res = await POST(resetRequest('wrong-secret'));
    expect(res.status).toBe(404);
    expect(mocks.mockReset).not.toHaveBeenCalled();
  });

  it('returns 404 when no secret is configured, even with an empty header', async () => {
    vi.stubEnv('E2E_VERIFICATION_SECRET', '');
    const res = await POST(resetRequest(''));
    expect(res.status).toBe(404);
    expect(mocks.mockReset).not.toHaveBeenCalled();
  });

  it('resets every store when every gate matches', async () => {
    const res = await POST(resetRequest(SECRET));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.mockReset).toHaveBeenCalledTimes(1);
    expect(mocks.mockDeleteThrottle).toHaveBeenCalledWith('key', '');
    expect(mocks.mockRevalidateTag).toHaveBeenCalledWith('settings', { expire: 0 });
    expect(mocks.mockRevalidateTag).toHaveBeenCalledWith('delivery-fee', { expire: 0 });
  });

  it('returns 500 when the durable throttle clear fails', async () => {
    mocks.mockDeleteThrottle.mockResolvedValue({ error: { message: 'DB down' } });
    const res = await POST(resetRequest(SECRET));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'DB down' });
    expect(mocks.mockRevalidateTag).not.toHaveBeenCalled();
  });
});
