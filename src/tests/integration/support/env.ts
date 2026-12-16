function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`[integration] Missing required environment variable: ${name}`);
  }
  return value;
}

function requiredNumber(name: string): number {
  const value = Number(required(name));
  if (!Number.isFinite(value)) {
    throw new Error(`[integration] Environment variable ${name} must be a number`);
  }
  return value;
}

/**
 * Environment contract for the DB integration suite. The Vitest config fails
 * fast when the hosted Supabase values from .env are missing or still placeholders.
 */
export const integrationEnv = {
  get supabaseUrl(): string {
    return required('NEXT_PUBLIC_SUPABASE_URL');
  },
  get serviceKey(): string {
    return (
      process.env.SUPABASE_SECRET_KEY?.trim() ||
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
      required('SUPABASE_SECRET_KEY')
    );
  },
  get anonKey(): string {
    return (
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
      required('NEXT_PUBLIC_SUPABASE_ANON_KEY')
    );
  },
  get restoId(): string {
    return required('NEXT_PUBLIC_RESTO_ID');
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
};
