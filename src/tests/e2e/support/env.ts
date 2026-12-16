import path from 'path';
import dotenv from 'dotenv';

// Config loads these too; specs may also run under a different runner entry,
// so load them here with the same precedence (process env wins).
const repoRoot = path.resolve(__dirname, '../../../..');
dotenv.config({ path: path.join(repoRoot, '.env') });
dotenv.config({ path: path.join(repoRoot, '.env.e2e') });

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`[e2e] Missing required environment variable: ${name}`);
  }
  return value;
}

function requiredNumber(name: string): number {
  const value = Number(required(name));
  if (!Number.isFinite(value)) {
    throw new Error(`[e2e] Environment variable ${name} must be a number`);
  }
  return value;
}

export const e2eEnv = {
  get baseURL(): string {
    return process.env.E2E_BASE_URL?.trim() || 'http://localhost:3000';
  },
  get supabaseUrl(): string {
    return required('NEXT_PUBLIC_SUPABASE_URL');
  },
  get supabaseServiceKey(): string {
    const key =
      process.env.SUPABASE_SECRET_KEY?.trim() ||
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!key) {
      throw new Error('[e2e] Missing SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');
    }
    return key;
  },
  get restoId(): string {
    return required('NEXT_PUBLIC_RESTO_ID');
  },
  get adminPassword(): string {
    return required('ADMIN_PASSWORD');
  },
  get jwtSecret(): string {
    return required('JWT_SECRET');
  },
  get restoLat(): number {
    return requiredNumber('NEXT_PUBLIC_RESTO_LAT');
  },
  get restoLng(): number {
    return requiredNumber('NEXT_PUBLIC_RESTO_LNG');
  },
  get razorpayPublicKeyId(): string {
    const value = required('NEXT_PUBLIC_RAZORPAY_KEY_ID');
    if (!value.startsWith('rzp_test_')) {
      throw new Error(
        '[e2e] NEXT_PUBLIC_RAZORPAY_KEY_ID must be a Razorpay test-mode key (rzp_test_...); refusing live provider calls',
      );
    }
    return value;
  },
  get razorpayKeyId(): string {
    const value = required('RAZORPAY_KEY_ID');
    if (!value.startsWith('rzp_test_')) {
      throw new Error(
        '[e2e] RAZORPAY_KEY_ID must be a Razorpay test-mode key (rzp_test_...); refusing live provider calls',
      );
    }
    return value;
  },
  get razorpayKeySecret(): string {
    return required('RAZORPAY_KEY_SECRET');
  },
};
