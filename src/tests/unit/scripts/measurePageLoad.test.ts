// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { jwtVerify } from 'jose';
import {
  ADMIN_ROUTES,
  PUBLIC_ROUTES,
  deriveAdminSecret,
  formatMeasurementTable,
  median,
  parseMeasureArgs,
  signAdminSessionToken,
} from '../../../../scripts/lib/measure-page-load-lib.mjs';

describe('measure-page-load helpers', () => {
  it('covers all required authenticated admin and public routes', () => {
    expect(ADMIN_ROUTES).toEqual([
      '/admin/orders',
      '/admin/menu',
      '/admin/reports',
      '/admin/cancelled-orders',
      '/admin/riders',
      '/admin/settings',
      '/admin/settlements',
      '/admin/offers',
      '/admin/plan',
    ]);
    expect(PUBLIC_ROUTES).toEqual([
      '/',
      '/checkout',
      '/track',
      '/rider/login',
      '/admin/login',
    ]);
  });

  it('parses CLI arguments and trims trailing slashes on baseUrl', () => {
    const parsed = parseMeasureArgs([
      '--base-url=http://127.0.0.1:3100/',
      '--runs',
      '5',
      '--json',
      '--no-browser',
      '--out',
      'report.json',
    ]);
    expect(parsed).toEqual({
      baseUrl: 'http://127.0.0.1:3100',
      runs: 5,
      jsonOnly: true,
      skipBrowser: true,
      outPath: 'report.json',
    });
  });

  it('mints a verifiable admin JWT using HKDF derivation without exposing secret text', async () => {
    const env = { JWT_SECRET: 'unit-test-secret-do-not-use-in-prod-32chars' };
    const token = await signAdminSessionToken(7, env);
    const { payload } = await jwtVerify(token, deriveAdminSecret(env), {
      issuer: 'go4bite',
      audience: 'go4bite:admin',
    });
    expect(payload.role).toBe('admin');
    expect(payload.token_version).toBe(7);
  });

  it('computes odd/even medians and formats table output cleanly', () => {
    expect(median([30, 10, 20])).toBe(20);
    expect(median([10, 40, 20, 30])).toBe(25);

    const table = formatMeasurementTable({
      baseUrl: 'http://127.0.0.1:3100',
      runs: 3,
      measuredAt: '2026-12-18T00:00:00.000Z',
      routes: [
        {
          route: '/admin/orders',
          auth: true,
          status: 200,
          ttfbMs: 12,
          totalMs: 140,
          htmlBytes: 102400,
          scriptKb: 280.5,
          fcpMs: 410,
          lcpMs: 650,
          actionCount: 2,
          adminApiGetCount: 1,
        },
      ],
      clientNav: {
        from: '/admin/menu',
        to: '/admin/orders',
        durationMs: 250,
        actionCount: 1,
        adminApiGetCount: 1,
      },
    });
    expect(table).toContain('/admin/orders');
    expect(table).toContain('280.5');
    expect(table).toContain('Client nav (/admin/menu -> /admin/orders): 1 Server Actions, 1 /api/admin GETs');
  });
});
