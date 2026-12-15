import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Hoisted Mocks ──────────────────────────────────────────────────────────
const mockCookiesStore = vi.hoisted(() => ({
  set: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
}));

const mockHeadersGet = vi.hoisted(() => vi.fn((name: string) => {
  if (name === 'x-real-ip') return '198.51.100.2';
  return null;
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => mockCookiesStore),
  headers: vi.fn(async () => ({ get: mockHeadersGet })),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  signAdminSession: vi.fn().mockResolvedValue('admin_token_jwt'),
  verifyAdminSession: vi.fn().mockResolvedValue({ success: true, session: { role: 'admin' } }),
  signRiderSession: vi.fn().mockResolvedValue('rider_token_jwt'),
  verifyRiderToken: vi.fn().mockResolvedValue({ success: true, session: { id: 'rider-1' } }),
}));

vi.mock('@/lib/auth', () => ({
  signAdminSession: authMocks.signAdminSession,
  verifyAdminSession: authMocks.verifyAdminSession,
  signRiderSession: authMocks.signRiderSession,
  verifyRiderToken: authMocks.verifyRiderToken,
}));

vi.mock('@/lib/license', () => ({
  checkLicense: vi.fn().mockResolvedValue({ state: 'valid' }),
}));

vi.mock('@/lib/rateLimit', () => ({
  rateLimit: vi.fn().mockReturnValue({ allowed: true }),
}));

const throttleMocks = vi.hoisted(() => ({
  consumeAuthAttempt: vi.fn(),
  clearAuthAttempts: vi.fn(),
}));

vi.mock('@/lib/authThrottle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/authThrottle')>();
  return {
    ...actual,
    consumeAuthAttempt: throttleMocks.consumeAuthAttempt,
    clearAuthAttempts: throttleMocks.clearAuthAttempts,
  };
});

const breachMocks = vi.hoisted(() => ({
  checkBreachedPassword: vi.fn(),
}));

vi.mock('@/lib/breachedPassword', () => ({
  checkBreachedPassword: breachMocks.checkBreachedPassword,
}));

const supabaseMocks = vi.hoisted(() => ({
  from: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  upsert: vi.fn(),
  eq: vi.fn(),
  single: vi.fn(),
  maybeSingle: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: supabaseMocks.from,
    rpc: supabaseMocks.rpc,
  },
}));

vi.mock('bcryptjs', () => ({
  default: {
    hash: vi.fn().mockResolvedValue('$2a$10$mockedbcryptpasswordhash12345'),
    compare: vi.fn(),
  },
}));

import bcrypt from 'bcryptjs';
import { login, changePassword } from '@/app/actions/authActions';
import { loginRider } from '@/app/actions/riderActions.server';
import { createRider, resetRiderPassword } from '@/app/actions/riderManagementActions';
import {
  ADMIN_LOGIN_IP_POLICY,
  ADMIN_LOGIN_GLOBAL_POLICY,
} from '@/lib/authThrottle';

describe('authHardening (VC-3.1 & VC-3.2)', () => {
  const TEST_PASSWORD = 'CorrectHorseBatteryStaple123!';
  const VALID_NEW_PASSWORD = 'BrandNewSecurePassword2026!';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ADMIN_PASSWORD = TEST_PASSWORD;
    process.env.JWT_SECRET = 'super-secret-jwt-key-for-testing-1234';
    process.env.TRUST_PROXY = '1';

    // Default supabase chaining
    const chain: Record<string, unknown> = {
      select: supabaseMocks.select,
      insert: supabaseMocks.insert,
      update: supabaseMocks.update,
      upsert: supabaseMocks.upsert,
      eq: supabaseMocks.eq,
      single: supabaseMocks.single,
      maybeSingle: supabaseMocks.maybeSingle,
      then: (resolve: (val: { data: unknown; error: unknown }) => void) =>
        resolve({ data: null, error: null }),
    };
    supabaseMocks.from.mockReturnValue(chain);
    supabaseMocks.select.mockReturnValue(chain);
    supabaseMocks.insert.mockReturnValue(chain);
    supabaseMocks.update.mockReturnValue(chain);
    supabaseMocks.upsert.mockReturnValue(chain);
    supabaseMocks.eq.mockReturnValue(chain);
    supabaseMocks.single.mockResolvedValue({ data: null, error: null });
    supabaseMocks.maybeSingle.mockResolvedValue({ data: null, error: null });
    supabaseMocks.rpc.mockResolvedValue({ data: 1, error: null });

    // Default throttle allow
    throttleMocks.consumeAuthAttempt.mockResolvedValue({
      allowed: true,
      remaining: 4,
      retryAfterSeconds: 0,
    });
    throttleMocks.clearAuthAttempts.mockResolvedValue(undefined);

    // Default breach check safe
    breachMocks.checkBreachedPassword.mockResolvedValue('safe');

    // Default bcrypt compare matches
    vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
  });

  // ══════════════════════════════════════════════════════════════════════════
  // VC-3.1: Durable Throttling — Admin Login
  // ══════════════════════════════════════════════════════════════════════════
  describe('VC-3.1: Admin login throttling', () => {
    it('when durable IP throttle denies, returns failure, signAdminSession not called, no cookie set', async () => {
      throttleMocks.consumeAuthAttempt.mockImplementation(async (key: string) => {
        if (key.startsWith('admin:login:ip:')) {
          return { allowed: false, remaining: 0, retryAfterSeconds: 900 };
        }
        return { allowed: true, remaining: 50, retryAfterSeconds: 0 };
      });

      const res = await login(TEST_PASSWORD);

      expect(res.success).toBe(false);
      expect(res.error).toBe('Too many login attempts. Please try again later.');
      expect(authMocks.signAdminSession).not.toHaveBeenCalled();
      expect(mockCookiesStore.set).not.toHaveBeenCalled();
    });

    it('when durable global throttle denies, returns failure, signAdminSession not called, no cookie set', async () => {
      throttleMocks.consumeAuthAttempt.mockImplementation(async (key: string) => {
        if (key === 'admin:login:global') {
          return { allowed: false, remaining: 0, retryAfterSeconds: 300 };
        }
        return { allowed: true, remaining: 4, retryAfterSeconds: 0 };
      });

      const res = await login(TEST_PASSWORD);

      expect(res.success).toBe(false);
      expect(res.error).toBe('Too many login attempts. Please try again later.');
      expect(authMocks.signAdminSession).not.toHaveBeenCalled();
      expect(mockCookiesStore.set).not.toHaveBeenCalled();
    });

    it('successful login calls clearAuthAttempts on IP key but NOT global key', async () => {
      const res = await login(TEST_PASSWORD);

      expect(res.success).toBe(true);
      expect(throttleMocks.clearAuthAttempts).toHaveBeenCalledTimes(1);
      expect(throttleMocks.clearAuthAttempts).toHaveBeenCalledWith('admin:login:ip:198.51.100.2');
      expect(throttleMocks.clearAuthAttempts).not.toHaveBeenCalledWith('admin:login:global');
      expect(authMocks.signAdminSession).toHaveBeenCalledOnce();
      expect(mockCookiesStore.set).toHaveBeenCalledWith(
        '__Host-admin_session',
        'admin_token_jwt',
        expect.any(Object)
      );
    });

    it('failed login (wrong password) does NOT call clearAuthAttempts', async () => {
      vi.mocked(bcrypt.compare).mockResolvedValue(false as never);

      const res = await login('WrongPassword123!');

      expect(res.success).toBe(false);
      expect(res.error).toBe('Invalid password');
      expect(throttleMocks.clearAuthAttempts).not.toHaveBeenCalled();
      expect(authMocks.signAdminSession).not.toHaveBeenCalled();
      expect(mockCookiesStore.set).not.toHaveBeenCalled();
    });

    it('durable throttle error (fail-closed) causes login to fail cleanly with no credentials logged', async () => {
      throttleMocks.consumeAuthAttempt.mockResolvedValue({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 900,
        unavailable: true,
      });

      const res = await login(TEST_PASSWORD);

      expect(res.success).toBe(false);
      expect(res.error).toBe('Too many login attempts. Please try again later.');
      expect(authMocks.signAdminSession).not.toHaveBeenCalled();
    });

    it('verifies consumeAuthAttempt is invoked with ADMIN_LOGIN_IP_POLICY and ADMIN_LOGIN_GLOBAL_POLICY', async () => {
      await login(TEST_PASSWORD);

      expect(throttleMocks.consumeAuthAttempt).toHaveBeenCalledWith(
        'admin:login:ip:198.51.100.2',
        ADMIN_LOGIN_IP_POLICY
      );
      expect(throttleMocks.consumeAuthAttempt).toHaveBeenCalledWith(
        'admin:login:global',
        ADMIN_LOGIN_GLOBAL_POLICY
      );
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // VC-3.1: Rider Login — deliberately unthrottled
  // ══════════════════════════════════════════════════════════════════════════
  describe('VC-3.1: Rider login is not throttled', () => {
    const RIDER_PHONE = '+91 91234 56789';
    const RIDER_PASS = 'RiderPassSecret123!';
    const MOCK_RIDER = {
      id: 'd3b07384-d113-491b-b4a1-77ffc26a6c4b',
      name: 'Rider Dave',
      phone: '+919123456789',
      password_hash: '$2a$10$mockedbcryptpasswordhash12345',
      is_active: true,
      token_version: 1,
    };

    beforeEach(() => {
      supabaseMocks.single.mockResolvedValue({ data: MOCK_RIDER, error: null });
    });

    it('logs in with the correct password after repeated attempts', async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const res = await loginRider(RIDER_PHONE, RIDER_PASS);
        expect(res.success).toBe(true);
      }
    });

    it('does not consult the auth throttle', async () => {
      const res = await loginRider(RIDER_PHONE, RIDER_PASS);

      expect(res.success).toBe(true);
      expect(throttleMocks.consumeAuthAttempt).not.toHaveBeenCalled();
      expect(throttleMocks.clearAuthAttempts).not.toHaveBeenCalled();
    });

    it('failed rider login does not create a session', async () => {
      vi.mocked(bcrypt.compare).mockResolvedValue(false as never);

      const res = await loginRider(RIDER_PHONE, 'WrongPassword!');

      expect(res.success).toBe(false);
      expect(res.error).toBe('Invalid phone or password');
      expect(authMocks.signRiderSession).not.toHaveBeenCalled();
      expect(mockCookiesStore.set).not.toHaveBeenCalled();
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // VC-3.2: Password Policy & Breach Defense
  // ══════════════════════════════════════════════════════════════════════════
  describe('VC-3.2: Password policy & breach checks', () => {
    describe('changePassword', () => {
      it('rejects password shorter than 12 characters', async () => {
        const res = await changePassword(TEST_PASSWORD, 'short123');

        expect(res.success).toBe(false);
        expect(res.error).toBe('Password must be at least 12 characters long');
        expect(supabaseMocks.rpc).not.toHaveBeenCalled();
        expect(supabaseMocks.upsert).not.toHaveBeenCalled();
      });

      it('rejects new password equal to current password', async () => {
        const res = await changePassword(TEST_PASSWORD, TEST_PASSWORD);

        expect(res.success).toBe(false);
        expect(res.error).toBe('New password cannot be the same as current password');
        expect(supabaseMocks.rpc).not.toHaveBeenCalled();
        expect(supabaseMocks.upsert).not.toHaveBeenCalled();
      });

      it('rejects new password containing admin/owner identifiers', async () => {
        const res = await changePassword(TEST_PASSWORD, 'MySecretadminPassword123!');

        expect(res.success).toBe(false);
        expect(res.error).toBe('Password must not contain your name, phone number, or username');
        expect(supabaseMocks.rpc).not.toHaveBeenCalled();
        expect(supabaseMocks.upsert).not.toHaveBeenCalled();
      });

      it('rejects breached password with user-safe error and does NOT update credentials or bump epoch', async () => {
        breachMocks.checkBreachedPassword.mockResolvedValue('breached');

        const res = await changePassword(TEST_PASSWORD, VALID_NEW_PASSWORD);

        expect(res.success).toBe(false);
        expect(res.error).toBe(
          'This password has appeared in a data breach. Choose a stronger password.'
        );
        expect(breachMocks.checkBreachedPassword).toHaveBeenCalledWith(VALID_NEW_PASSWORD);
        expect(supabaseMocks.rpc).not.toHaveBeenCalled();
        expect(supabaseMocks.upsert).not.toHaveBeenCalled();
      });

      it('when breach check returns unavailable, password change proceeds safely', async () => {
        breachMocks.checkBreachedPassword.mockResolvedValue('unavailable');
        supabaseMocks.upsert.mockResolvedValue({ error: null });

        const res = await changePassword(TEST_PASSWORD, VALID_NEW_PASSWORD);

        expect(res.success).toBe(true);
        expect(supabaseMocks.rpc).toHaveBeenCalledWith('bump_admin_session_version');
        expect(supabaseMocks.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'owner',
            password_hash: expect.any(String),
          })
        );
      });
    });

    describe('createRider', () => {
      it('rejects password shorter than 12 characters', async () => {
        const res = await createRider('John Rider', 'johnrider', '+919123456789', 'shortPass1');

        expect(res.success).toBe(false);
        expect(res.error).toBe('Password must be at least 12 characters long');
        expect(supabaseMocks.insert).not.toHaveBeenCalled();
      });

      it('rejects password containing rider identifiers (name, username, or phone)', async () => {
        const res = await createRider(
          'John Rider',
          'johnrider',
          '+919123456789',
          'SuperSecretjohnriderPass!'
        );

        expect(res.success).toBe(false);
        expect(res.error).toBe('Password must not contain your name, phone number, or username');
        expect(supabaseMocks.insert).not.toHaveBeenCalled();
      });

      it('rejects breached password and does NOT insert rider', async () => {
        breachMocks.checkBreachedPassword.mockResolvedValue('breached');

        const res = await createRider(
          'John Rider',
          'johnrider',
          '+919123456789',
          VALID_NEW_PASSWORD
        );

        expect(res.success).toBe(false);
        expect(res.error).toBe(
          'This password has appeared in a data breach. Choose a stronger password.'
        );
        expect(supabaseMocks.insert).not.toHaveBeenCalled();
      });

      it('when breach check returns unavailable, rider creation proceeds', async () => {
        breachMocks.checkBreachedPassword.mockResolvedValue('unavailable');
        const createdRider = {
          id: 'new-rider-id',
          name: 'John Rider',
          username: 'johnrider',
          phone: '+919123456789',
        };
        supabaseMocks.single.mockResolvedValue({ data: createdRider, error: null });

        const res = await createRider(
          'John Rider',
          'johnrider',
          '+919123456789',
          VALID_NEW_PASSWORD
        );

        expect(res.success).toBe(true);
        expect(res.data).toEqual(createdRider);
        expect(supabaseMocks.insert).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'John Rider',
            username: 'johnrider',
            phone: '+919123456789',
            password_hash: expect.any(String),
          })
        );
      });
    });

    describe('resetRiderPassword', () => {
      const RIDER_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';

      beforeEach(() => {
        supabaseMocks.single.mockResolvedValue({
          data: {
            name: 'Alice Rider',
            username: 'alicerider',
            phone: '+919123456789',
          },
          error: null,
        });
      });

      it('fetches rider details and rejects password shorter than 12 characters', async () => {
        const res = await resetRiderPassword(RIDER_ID, 'shortPass1');

        expect(res.success).toBe(false);
        expect(res.error).toBe('Password must be at least 12 characters long');
        expect(supabaseMocks.update).not.toHaveBeenCalled();
      });

      it('rejects password containing rider identifier (e.g. username)', async () => {
        const res = await resetRiderPassword(RIDER_ID, 'Secretalicerider2026!');

        expect(res.success).toBe(false);
        expect(res.error).toBe('Password must not contain your name, phone number, or username');
        expect(supabaseMocks.update).not.toHaveBeenCalled();
      });

      it('rejects breached password and does NOT update rider table or bump epoch', async () => {
        breachMocks.checkBreachedPassword.mockResolvedValue('breached');

        const res = await resetRiderPassword(RIDER_ID, VALID_NEW_PASSWORD);

        expect(res.success).toBe(false);
        expect(res.error).toBe(
          'This password has appeared in a data breach. Choose a stronger password.'
        );
        expect(supabaseMocks.update).not.toHaveBeenCalled();
      });

      it('when breach check returns unavailable, reset proceeds and bumps token_version', async () => {
        breachMocks.checkBreachedPassword.mockResolvedValue('unavailable');

        const res = await resetRiderPassword(RIDER_ID, VALID_NEW_PASSWORD);

        expect(res.success).toBe(true);
        expect(supabaseMocks.update).toHaveBeenCalledWith(
          expect.objectContaining({
            password_hash: expect.any(String),
            token_version: expect.any(Number),
          })
        );
      });
    });
  });
});
