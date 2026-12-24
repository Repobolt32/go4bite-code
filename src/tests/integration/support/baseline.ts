import { supabaseAdmin, resolveRestaurantId } from './db';

export const TEST_DELIVERY_FLAT_UP_TO_2_KM = 20;
export const TEST_DELIVERY_PER_KM_ABOVE_2 = 12;
export const TEST_RIDER_BASE_FLAT_UP_TO_2_KM = 20;
export const TEST_RIDER_BASE_PER_KM_ABOVE_2 = 12;

export function expectedDeliveryFee(distanceKm: number): number {
  if (distanceKm <= 2) return TEST_DELIVERY_FLAT_UP_TO_2_KM;
  return Math.round(distanceKm * TEST_DELIVERY_PER_KM_ABOVE_2);
}

/**
 * The app's checkout reads singleton settings rows (`restaurant_settings` id=1,
 * `app_settings` id='global', active offers, tenant tax profile). Integration
 * fixtures snapshot the rows they need, write deterministic test values, and
 * restore the exact prior state in `finally`. Files run serially
 * (`fileParallelism: false`), so this cannot race another test file.
 */
export async function acquireStorefrontBaseline(): Promise<() => Promise<void>> {
  const restaurantId = await resolveRestaurantId();

  const { data: settingsBefore, error: settingsReadError } = await supabaseAdmin
    .from('restaurant_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  if (settingsReadError) {
    throw new Error(`[integration] Failed to snapshot restaurant_settings: ${settingsReadError.message}`);
  }

  const { data: appSettingsBefore, error: appReadError } = await supabaseAdmin
    .from('app_settings')
    .select('*')
    .eq('id', 'global')
    .maybeSingle();
  if (appReadError) {
    throw new Error(`[integration] Failed to snapshot app_settings: ${appReadError.message}`);
  }

  const { data: activeOffers, error: offersReadError } = await supabaseAdmin
    .from('offers')
    .select('id')
    .eq('active', true);
  if (offersReadError) {
    throw new Error(`[integration] Failed to snapshot offers: ${offersReadError.message}`);
  }

  const { data: profileBefore, error: profileReadError } = await supabaseAdmin
    .from('restaurant_profile')
    .select('*')
    .eq('restaurant_id', restaurantId)
    .maybeSingle();
  if (profileReadError) {
    throw new Error(`[integration] Failed to snapshot restaurant_profile: ${profileReadError.message}`);
  }

  const activeOfferIds = (activeOffers ?? []).map((row) => row.id as string);

  const { error: settingsUpsertError } = await supabaseAdmin
    .from('restaurant_settings')
    .upsert({
      id: 1,
      online_status: true,
      prep_time_minutes: 20,
      auto_reject_minutes: 60,
      min_order_amount: 0,
      cancellation_fee: 0,
      open_time: '00:00:00',
      close_time: '23:59:59',
      updated_at: new Date().toISOString(),
    });
  if (settingsUpsertError) {
    throw new Error(`[integration] Failed to configure restaurant_settings: ${settingsUpsertError.message}`);
  }

  const { error: appUpsertError } = await supabaseAdmin
    .from('app_settings')
    .upsert({
      id: 'global',
      delivery_enabled: true,
      max_delivery_radius: 50,
      delivery_flat_upto_2_km: TEST_DELIVERY_FLAT_UP_TO_2_KM,
      delivery_per_km_above_2: TEST_DELIVERY_PER_KM_ABOVE_2,
      rider_base_flat_upto_2_km: TEST_RIDER_BASE_FLAT_UP_TO_2_KM,
      rider_base_per_km_above_2: TEST_RIDER_BASE_PER_KM_ABOVE_2,
      return_pay_enabled: false,
      return_pay_per_km: 3,
      peak_pay_enabled: false,
      peak_pay_start: null,
      peak_pay_end: null,
      peak_pay_amount: 0,
      updated_at: new Date().toISOString(),
    });
  if (appUpsertError) {
    throw new Error(`[integration] Failed to configure app_settings: ${appUpsertError.message}`);
  }

  if (activeOfferIds.length > 0) {
    const { error: offersOffError } = await supabaseAdmin
      .from('offers')
      .update({ active: false })
      .in('id', activeOfferIds);
    if (offersOffError) {
      throw new Error(`[integration] Failed to deactivate offers: ${offersOffError.message}`);
    }
  }

  if (profileBefore) {
    const { error: profileUpdateError } = await supabaseAdmin
      .from('restaurant_profile')
      .update({ tax_enabled: false })
      .eq('restaurant_id', restaurantId);
    if (profileUpdateError) {
      throw new Error(`[integration] Failed to configure restaurant_profile: ${profileUpdateError.message}`);
    }
  }

  return async () => {
    if (settingsBefore) {
      await supabaseAdmin.from('restaurant_settings').upsert(settingsBefore);
    } else {
      await supabaseAdmin.from('restaurant_settings').delete().eq('id', 1);
    }
    if (appSettingsBefore) {
      await supabaseAdmin.from('app_settings').upsert(appSettingsBefore);
    } else {
      await supabaseAdmin.from('app_settings').delete().eq('id', 'global');
    }
    if (activeOfferIds.length > 0) {
      await supabaseAdmin.from('offers').update({ active: true }).in('id', activeOfferIds);
    }
    if (profileBefore) {
      await supabaseAdmin.from('restaurant_profile').upsert(profileBefore);
    }
  };
}
