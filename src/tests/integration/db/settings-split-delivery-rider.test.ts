import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { supabaseAdmin } from '../support/db';
import { mintAdminToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import { updateAppSettings } from '@/app/actions/settingsActions';
import { getDeliveryFeeConfig } from '@/lib/deliveryFeeConfig';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';

const SETTINGS_COLUMNS =
  'delivery_flat_upto_2_km, delivery_per_km_above_2, rider_base_flat_upto_2_km, rider_base_per_km_above_2, return_pay_enabled, return_pay_per_km, peak_pay_enabled, peak_pay_start, peak_pay_end, peak_pay_amount';

let appSettingsSnapshot: Array<Record<string, unknown>> = [];

function normalizeSettings(row: Record<string, unknown> | null) {
  const r = row ?? {};
  return {
    delivery_flat_upto_2_km: Number(r.delivery_flat_upto_2_km),
    delivery_per_km_above_2: Number(r.delivery_per_km_above_2),
    rider_base_flat_upto_2_km: Number(r.rider_base_flat_upto_2_km),
    rider_base_per_km_above_2: Number(r.rider_base_per_km_above_2),
    return_pay_enabled: Boolean(r.return_pay_enabled),
    return_pay_per_km: Number(r.return_pay_per_km),
    peak_pay_enabled: Boolean(r.peak_pay_enabled),
    peak_pay_start: r.peak_pay_start ?? null,
    peak_pay_end: r.peak_pay_end ?? null,
    peak_pay_amount: Number(r.peak_pay_amount),
  };
}

async function readSettings() {
  const { data, error } = await supabaseAdmin
    .from('app_settings')
    .select(SETTINGS_COLUMNS)
    .eq('id', 'global')
    .single();
  if (error || !data) {
    throw new Error(`[integration] read app_settings failed: ${error?.message ?? 'no row'}`);
  }
  return normalizeSettings(data as Record<string, unknown>);
}

async function restoreAppSettings(): Promise<void> {
  if (appSettingsSnapshot.length === 0) return;
  const { error } = await supabaseAdmin.from('app_settings').upsert(appSettingsSnapshot);
  if (error) throw new Error(`[integration] restore app_settings failed: ${error.message}`);
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

describe('settings split delivery charge / rider payout against hosted DB', () => {
  beforeAll(async () => {
    const { data, error } = await supabaseAdmin.from('app_settings').select('*');
    if (error || !data) {
      throw new Error(`[integration] snapshot app_settings failed: ${error?.message ?? 'no rows'}`);
    }
    appSettingsSnapshot = data as Array<Record<string, unknown>>;
    if (!appSettingsSnapshot.some((row) => row.id === 'global')) {
      throw new Error('[integration] app_settings global row missing');
    }
  });

  beforeEach(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    await restoreAppSettings();
  });

  afterAll(async () => {
    integrationRequest.reset();
    await restoreAppSettings();
    const { data: restored, error } = await supabaseAdmin
      .from('app_settings')
      .select(SETTINGS_COLUMNS)
      .eq('id', 'global')
      .single();
    if (error || !restored) {
      throw new Error(`[integration] verify restore failed: ${error?.message ?? 'no row'}`);
    }
    const snapshotGlobal = appSettingsSnapshot.find((row) => row.id === 'global');
    expect(normalizeSettings(restored as Record<string, unknown>)).toEqual(
      normalizeSettings(snapshotGlobal ?? null),
    );
  }, 60_000);

  it('persists both rate pairs plus return/peak settings and serves customer and rider readers', async () => {
    const result = await updateAppSettings({
      delivery_flat_upto_2_km: 33,
      delivery_per_km_above_2: 21,
      rider_base_flat_upto_2_km: 28,
      rider_base_per_km_above_2: 16,
      return_pay_enabled: true,
      return_pay_per_km: 4,
      peak_pay_enabled: true,
      peak_pay_start: '19:00',
      peak_pay_end: '22:00',
      peak_pay_amount: 15,
    });
    expect(result.success, result.error).toBe(true);

    expect(await readSettings()).toEqual({
      delivery_flat_upto_2_km: 33,
      delivery_per_km_above_2: 21,
      rider_base_flat_upto_2_km: 28,
      rider_base_per_km_above_2: 16,
      return_pay_enabled: true,
      return_pay_per_km: 4,
      peak_pay_enabled: true,
      peak_pay_start: '19:00',
      peak_pay_end: '22:00',
      peak_pay_amount: 15,
    });

    expect(await getDeliveryFeeConfig()).toEqual({
      flatUpTo2Km: 33,
      perKmAbove2: 21,
    });
    expect(await getRiderPayoutConfig()).toEqual({
      flatUpTo2Km: 28,
      perKmAbove2: 16,
      returnPayEnabled: true,
      returnPayPerKm: 4,
      peakPayEnabled: true,
      peakPayStart: '19:00',
      peakPayEnd: '22:00',
      peakPayAmount: 15,
    });
  });

  it('rejects an invalid customer pair with a valid rider pair and leaves DB unchanged', async () => {
    const before = await readSettings();
    const result = await updateAppSettings({
      delivery_flat_upto_2_km: 20,
      delivery_per_km_above_2: 9,
      rider_base_flat_upto_2_km: 25,
      rider_base_per_km_above_2: 15,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/at least ₹10\/km/i);
    expect(result.error).not.toMatch(/rider base pay/i);
    expect(await readSettings()).toEqual(before);
  });

  it('rejects an invalid rider base pair with a valid customer pair and leaves DB unchanged', async () => {
    const before = await readSettings();
    const result = await updateAppSettings({
      delivery_flat_upto_2_km: 30,
      delivery_per_km_above_2: 20,
      rider_base_flat_upto_2_km: 20,
      rider_base_per_km_above_2: 9,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/rider base pay/i);
    expect(result.error).toMatch(/at least ₹10\/km/i);
    expect(await readSettings()).toEqual(before);
  });

  it('rejects half-pairs for either role and leaves DB unchanged', async () => {
    const before = await readSettings();
    const cases: Array<{ payload: Parameters<typeof updateAppSettings>[0]; error: string }> = [
      {
        payload: {
          delivery_flat_upto_2_km: 30,
          rider_base_flat_upto_2_km: 25,
          rider_base_per_km_above_2: 15,
        },
        error: 'Both delivery rate fields are required together.',
      },
      {
        payload: {
          delivery_per_km_above_2: 20,
          rider_base_flat_upto_2_km: 25,
          rider_base_per_km_above_2: 15,
        },
        error: 'Both delivery rate fields are required together.',
      },
      {
        payload: {
          delivery_flat_upto_2_km: 30,
          delivery_per_km_above_2: 20,
          rider_base_flat_upto_2_km: 25,
        },
        error: 'Both rider base pay rate fields are required together.',
      },
      {
        payload: {
          delivery_flat_upto_2_km: 30,
          delivery_per_km_above_2: 20,
          rider_base_per_km_above_2: 15,
        },
        error: 'Both rider base pay rate fields are required together.',
      },
    ];

    for (const testCase of cases) {
      const result = await updateAppSettings(testCase.payload);
      expect(result.success).toBe(false);
      expect(result.error).toBe(testCase.error);
      expect(await readSettings()).toEqual(before);
    }
  });
});
