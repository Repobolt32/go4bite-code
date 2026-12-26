import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  ROLE_AUDIENCE,
  getRoleSecret,
  type SessionRole,
} from '@/lib/jwtSecrets';

function asText(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8');
}

describe('jwtSecrets — rapido-drop role', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('registers a dedicated rapido-drop audience', () => {
    expect((['admin', 'rider', 'customer', 'tracking', 'rapido-drop'] as SessionRole[])).toContain('rapido-drop');
    expect(ROLE_AUDIENCE['rapido-drop']).toBe('go4bite:rapido-drop');
  });

  it('derives a distinct, deterministic 32-byte key for rapido-drop from JWT_SECRET', () => {
    vi.stubEnv('JWT_SECRET', 'test-jwt-secret-must-be-at-least-32-chars-long');
    vi.stubEnv('JWT_RAPIDO_DROP_SECRET', '');

    const first = getRoleSecret('rapido-drop');
    const second = getRoleSecret('rapido-drop');

    expect(first).toBeInstanceOf(Uint8Array);
    expect(first.length).toBe(32);
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(Array.from(first)).not.toEqual(Array.from(getRoleSecret('admin')));
    expect(Array.from(first)).not.toEqual(Array.from(getRoleSecret('tracking')));
  });

  it('uses JWT_RAPIDO_DROP_SECRET when set', () => {
    vi.stubEnv('JWT_SECRET', 'test-jwt-secret-must-be-at-least-32-chars-long');
    vi.stubEnv('JWT_RAPIDO_DROP_SECRET', 'dedicated-rapido-drop-secret-override-32chars');

    expect(asText(getRoleSecret('rapido-drop'))).toBe('dedicated-rapido-drop-secret-override-32chars');
  });

  it('enforces production strength on the dedicated override', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', 'x'.repeat(32));
    vi.stubEnv('JWT_RAPIDO_DROP_SECRET', 'too-short');

    expect(() => getRoleSecret('rapido-drop')).toThrow(/too weak/);
  });

  it('keeps existing role keys working', () => {
    vi.stubEnv('JWT_SECRET', 'test-jwt-secret-must-be-at-least-32-chars-long');

    expect(getRoleSecret('tracking').length).toBe(32);
    expect(getRoleSecret('admin').length).toBe(32);
  });
});
