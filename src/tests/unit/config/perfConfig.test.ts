import { describe, it, expect, afterEach, vi } from 'vitest';
import nextConfig from '../../../../next.config';
import capacitorConfig from '../../../../capacitor.config';

describe('next.config performance settings', () => {
  it('configures router staleTimes for instant back/forth navigation', () => {
    expect(nextConfig.experimental?.staleTimes).toEqual({
      dynamic: 30,
      static: 180,
    });
  });

  it('configures optimizePackageImports for heavy libraries', () => {
    expect(nextConfig.experimental?.optimizePackageImports).toContain('framer-motion');
  });

  it('configures modern image formats for smaller payload', () => {
    expect(nextConfig.images?.formats).toEqual(['image/avif', 'image/webp']);
  });
});

describe('capacitor.config performance settings', () => {
  it('points server.url to session-aware /rider entry instead of /rider/login', () => {
    expect(capacitorConfig.server?.url).toMatch(/\/rider$/);
  });

  it('disables cleartext in production configuration', () => {
    expect(capacitorConfig.server?.cleartext).toBe(false);
  });

  it('auto-hides the SplashScreen so a failed page load cannot trap the app', () => {
    expect(capacitorConfig.plugins?.SplashScreen?.launchAutoHide).toBe(true);
    expect(capacitorConfig.plugins?.SplashScreen?.launchShowDuration).toBe(5000);
  });
});

describe('capacitor.config build guard', () => {
  const originalUrl = process.env.CAPACITOR_SERVER_URL;
  const originalAllow = process.env.CAPACITOR_ALLOW_LOOPBACK;

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.CAPACITOR_SERVER_URL;
    else process.env.CAPACITOR_SERVER_URL = originalUrl;
    if (originalAllow === undefined) delete process.env.CAPACITOR_ALLOW_LOOPBACK;
    else process.env.CAPACITOR_ALLOW_LOOPBACK = originalAllow;
    vi.resetModules();
  });

  it('rejects a loopback server URL that would only work behind adb reverse', async () => {
    process.env.CAPACITOR_SERVER_URL = 'http://localhost:3000/rider';
    delete process.env.CAPACITOR_ALLOW_LOOPBACK;
    vi.resetModules();

    await expect(import('../../../../capacitor.config')).rejects.toThrow(/loopback/i);
  });

  it('allows loopback only when CAPACITOR_ALLOW_LOOPBACK=1', async () => {
    process.env.CAPACITOR_SERVER_URL = 'http://localhost:3000/rider';
    process.env.CAPACITOR_ALLOW_LOOPBACK = '1';
    vi.resetModules();

    const config = await import('../../../../capacitor.config');
    expect(config.default.server?.url).toBe('http://localhost:3000/rider');
  });
});
