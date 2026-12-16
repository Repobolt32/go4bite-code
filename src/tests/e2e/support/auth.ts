import { hkdfSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { supabase } from './db';
import { e2eEnv } from './env';

/**
 * Role-scoped tokens minted with the exact contract from src/lib/jwtSecrets.ts
 * and src/lib/auth.ts (issuer `go4bite`, audience `go4bite:<role>`, HS256,
 * HKDF-SHA256(JWT_SECRET, salt `go4bite-jwt-v2`, info `go4bite:<role>`)).
 * Specs cannot import those modules directly because they pull in server-only
 * `next/headers`.
 */
const JWT_ISSUER = 'go4bite';
const JWT_SALT = 'go4bite-jwt-v2';

type Role = 'admin' | 'rider' | 'customer';

function roleSecret(role: Role): Uint8Array {
  const overrideName =
    role === 'admin'
      ? 'JWT_ADMIN_SECRET'
      : role === 'rider'
        ? 'JWT_RIDER_SECRET'
        : 'JWT_CUSTOMER_SECRET';
  const override = process.env[overrideName]?.trim();
  if (override) return new TextEncoder().encode(override);

  return new Uint8Array(
    hkdfSync(
      'sha256',
      new TextEncoder().encode(e2eEnv.jwtSecret),
      new TextEncoder().encode(JWT_SALT),
      new TextEncoder().encode(`go4bite:${role}`),
      32
    )
  );
}

async function adminTokenVersion(): Promise<number> {
  const { data } = await supabase
    .from('admin_session_state')
    .select('token_version')
    .eq('id', 'global')
    .maybeSingle();
  const row = data as { token_version?: number } | null;
  return typeof row?.token_version === 'number' ? row.token_version : 0;
}

async function riderTokenVersion(riderId: string): Promise<number> {
  const { data } = await supabase
    .from('riders')
    .select('token_version')
    .eq('id', riderId)
    .maybeSingle();
  const row = data as { token_version?: number } | null;
  return typeof row?.token_version === 'number' ? row.token_version : 0;
}

export async function mintAdminToken(): Promise<string> {
  return new SignJWT({ role: 'admin', token_version: await adminTokenVersion() })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(JWT_ISSUER)
    .setAudience('go4bite:admin')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(roleSecret('admin'));
}

export async function mintRiderToken(rider: {
  id: string;
  name: string;
  phone: string;
}): Promise<string> {
  return new SignJWT({
    id: rider.id,
    name: rider.name,
    phone: rider.phone,
    role: 'rider',
    token_version: await riderTokenVersion(rider.id),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(JWT_ISSUER)
    .setAudience('go4bite:rider')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(roleSecret('rider'));
}

export async function signCustomerSession(
  phone: string,
  orderIds: string[],
  phoneVerified = false
): Promise<string> {
  return new SignJWT({ phone, orderIds, role: 'customer', phone_verified: phoneVerified })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(JWT_ISSUER)
    .setAudience('go4bite:customer')
    .setExpirationTime('1h')
    .sign(roleSecret('customer'));
}
