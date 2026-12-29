import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  deleteWebhookEvents,
  seedOrder,
  supabaseAdmin,
  supabaseAnon,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-RLS-${uniqueSuffix()}`;
const phones = {
  order: uniquePhone(),
  customer: uniquePhone('97'),
  rider: uniquePhone('96'),
};

const DENIAL = /denied|not found|could not find|permission|unauthorized|forbidden/i;

function denialText(err: unknown): string {
  const e = err as { message?: string; details?: string; hint?: string; code?: string };
  return [e?.message, e?.details, e?.hint, e?.code].filter(Boolean).join(' | ');
}

describe('RLS lockdown: anon client against real rows', () => {
  let riderId = '';
  let orderId = '';
  let batchId = '';
  let webhookEventId = '';
  let locationId: number | null = null;

  beforeAll(async () => {
    // Canary: a dead anon key would make every denial assertion below
    // false-pass. Fail loudly instead.
    const canary = await supabaseAnon.from('menu_items').select('id').limit(1);
    if (canary.error) {
      throw new Error(`[integration] anon client is not usable: ${canary.error.message}`);
    }

    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: phones.rider,
      isOnline: true,
    });
    riderId = rider.id;

    orderId = await seedOrder({
      customerName: `${TAG}-ORDER`,
      phone: phones.order,
      orderStatus: 'ready',
      riderId,
      riderEarning: 40,
    });

    const { error: itemError } = await supabaseAdmin.from('order_items').insert({
      order_id: orderId,
      menu_item_id: null,
      price_at_order: 200,
      quantity: 1,
    });
    if (itemError) throw new Error(`[integration] seed order_items: ${itemError.message}`);

    const { error: customerError } = await supabaseAdmin.from('customers').insert({
      name: `${TAG}-CUSTOMER`,
      phone: phones.customer,
    });
    if (customerError) throw new Error(`[integration] seed customers: ${customerError.message}`);

    const { error: settlementError } = await supabaseAdmin.from('rider_settlements').insert({
      rider_id: riderId,
      week_start: '2026-11-02',
      week_end: '2026-11-08',
      total_deliveries: 1,
      total_earnings: 40,
      total_amount: 40,
    });
    if (settlementError) throw new Error(`[integration] seed rider_settlements: ${settlementError.message}`);

    const { data: location, error: locationError } = await supabaseAdmin
      .from('rider_locations')
      .insert({
        rider_id: riderId,
        lat: 24.807,
        lng: 85.022,
        location: { lat: 24.807, lng: 85.022 },
      })
      .select('id')
      .single();
    if (locationError || !location) {
      throw new Error(`[integration] seed rider_locations: ${locationError?.message ?? 'no row'}`);
    }
    locationId = Number(location.id);

    const { data: batch, error: batchError } = await supabaseAdmin
      .from('batches')
      .insert({
        rider_id: riderId,
        rider_phone: phones.rider,
        order_ids: [orderId],
        stop_order: [orderId],
        status: 'pending',
      })
      .select('id')
      .single();
    if (batchError || !batch) throw new Error(`[integration] seed batches: ${batchError?.message ?? 'no row'}`);
    batchId = batch.id as string;

    const { error: codeError } = await supabaseAdmin.from('order_pickup_codes').insert({
      order_id: orderId,
      code_hash: `hash-${TAG}`,
      code_enc: 'enc',
    });
    if (codeError) throw new Error(`[integration] seed order_pickup_codes: ${codeError.message}`);

    const { error: otpError } = await supabaseAdmin.from('order_pickup_otps').insert({
      order_id: orderId,
      otp_code: '482913',
      attempts: 0,
      expires_at: new Date(Date.now() + 180_000).toISOString(),
    });
    if (otpError) throw new Error(`[integration] seed order_pickup_otps: ${otpError.message}`);

    const { error: returnError } = await supabaseAdmin.from('order_returns').insert({
      order_id: orderId,
      rider_id: riderId,
      status: 'pending',
      return_leg_earning: 20,
    });
    if (returnError) throw new Error(`[integration] seed order_returns: ${returnError.message}`);

    webhookEventId = `evt_it_${uniqueSuffix()}`;
    const { error: webhookError } = await supabaseAdmin.from('webhook_events').insert({
      event_id: webhookEventId,
      event_type: 'payment.captured',
      status: 'processed',
    });
    if (webhookError) throw new Error(`[integration] seed webhook_events: ${webhookError.message}`);
  });

  afterAll(async () => {
    await deleteWebhookEvents(webhookEventId ? [webhookEventId] : []);
    await deleteOrder(orderId);
    if (batchId) await supabaseAdmin.from('batches').delete().eq('id', batchId);
    await deleteCustomerByPhones([phones.customer]);
    await deleteRider(riderId);

    const { count: ordersLeft } = await supabaseAdmin
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('id', orderId);
    expect(ordersLeft ?? 0).toBe(0);
  });

  it('keeps public catalog readable to anon', async () => {
    for (const table of ['menu_items', 'categories', 'offers', 'restaurants', 'app_settings', 'restaurant_settings']) {
      const { error } = await supabaseAnon.from(table).select('id').limit(1);
      expect(error, `${table}: ${error?.message}`).toBeNull();
    }
  });

  it('returns zero rows / permission errors for seeded private rows', async () => {
    const checks: Array<[string, string, string | number]> = [
      ['orders', 'id', orderId],
      ['order_items', 'order_id', orderId],
      ['customers', 'phone', phones.customer],
      ['riders', 'id', riderId],
      ['rider_locations', 'rider_id', riderId],
      ['rider_settlements', 'rider_id', riderId],
      ['batches', 'id', batchId],
      ['order_pickup_codes', 'order_id', orderId],
      ['order_pickup_otps', 'order_id', orderId],
      ['order_returns', 'order_id', orderId],
      ['webhook_events', 'event_id', webhookEventId],
    ];

    for (const [table, column, value] of checks) {
      const oracle = await supabaseAdmin.from(table).select(column).eq(column, value);
      expect(oracle.error, `${table} oracle: ${oracle.error?.message}`).toBeNull();
      expect(oracle.data?.length ?? 0, `${table} oracle`).toBeGreaterThan(0);

      const { data, error } = await supabaseAnon.from(table).select(column).eq(column, value);
      expect(error !== null || (data?.length ?? 0) === 0, `${table}: ${error?.message}`).toBe(true);
      expect(data?.length ?? 0, table).toBe(0);
    }
  });

  it('denies anon writes to private tables', async () => {
    const orderInsert = await supabaseAnon.from('orders').insert({
      customer_name: `${TAG}-SPAM`,
      customer_phone: '9000000000',
      delivery_address: 'spam address',
      payment_method: 'cod',
      total_amount: 1,
      items: [],
    });
    expect(orderInsert.error).not.toBeNull();

    const webhookInsert = await supabaseAnon.from('webhook_events').insert({
      event_id: `evt_spam_${uniqueSuffix()}`,
      event_type: 'payment.captured',
      status: 'claimed',
    });
    expect(webhookInsert.error).not.toBeNull();

    const locationInsert = await supabaseAnon.from('rider_locations').insert({
      rider_id: riderId,
      lat: 0,
      lng: 0,
      location: { lat: 0, lng: 0 },
    });
    expect(locationInsert.error).not.toBeNull();

    // Broken-RLS cleanup: remove any rows the anon client managed to create.
    await supabaseAdmin.from('orders').delete().ilike('customer_name', `${TAG}-SPAM%`);
    await supabaseAdmin.from('webhook_events').delete().ilike('event_id', 'evt_spam_%');
    if (locationId !== null) {
      await supabaseAdmin
        .from('rider_locations')
        .delete()
        .eq('rider_id', riderId)
        .neq('id', locationId);
    }
  });

  it('denies anon execution of privileged RPCs', async () => {
    const acceptBatchBaseArgs: Record<string, unknown> = {
      p_rider_id: riderId,
      p_active_order_id: orderId,
      p_candidate_order_id: orderId,
      p_first_order_id: orderId,
      p_second_order_id: orderId,
      p_first_base_pay: 0,
      p_first_return_pay: 0,
      p_second_base_pay: 0,
      p_second_return_pay: 0,
      p_expected_restaurant_id: null,
      p_expected_active_status: 'ready',
      p_expected_active_distance_km: 3,
      p_expected_active_duration_seconds: 900,
      p_expected_active_lat: 24.81,
      p_expected_active_lng: 85.01,
      p_expected_active_prep_deadline: null,
      p_expected_active_accepted_at: null,
      p_expected_active_rider_accepted_at: null,
      p_expected_active_created_at: null,
      p_expected_active_eta_minutes: 15,
      p_expected_active_rider_earning: 0,
      p_expected_active_rider_peak_pay: 0,
      p_expected_candidate_status: 'ready',
      p_expected_candidate_distance_km: 3,
      p_expected_candidate_duration_seconds: 900,
      p_expected_candidate_lat: 24.81,
      p_expected_candidate_lng: 85.01,
      p_expected_candidate_prep_deadline: null,
      p_expected_candidate_accepted_at: null,
      p_expected_candidate_created_at: null,
      p_expected_candidate_eta_minutes: 15,
      p_expected_candidate_rider_earning: 0,
      p_expected_candidate_rider_peak_pay: 0,
      p_expected_rider_location_lat: null,
      p_expected_rider_location_lng: null,
      p_expected_rider_location_updated_at: null,
      p_expected_base_flat_up_to_2_km: 20,
      p_expected_base_per_km_above_2: 12,
      p_expected_return_pay_enabled: false,
      p_expected_return_pay_per_km: 3,
      p_expected_peak_pay_enabled: false,
      p_expected_peak_pay_start: null,
      p_expected_peak_pay_end: null,
      p_expected_peak_pay_amount: 0,
      p_trip_distance_km: 2.8,
    };
    const acceptBatchArgsWithSoloMetrics = {
      ...acceptBatchBaseArgs,
      p_active_solo_metrics: null,
      p_candidate_solo_metrics: null,
    };
    const probes: Array<[string, Record<string, unknown> | undefined]> = [
      ['create_order_with_items', { p_order: {}, p_items: [] }],
      ['deliver_order', { p_order_id: orderId, p_rider_id: riderId, p_rider_earning: 999 }],
      ['increment_rider_settlement', { p_rider_id: riderId, p_amount: 1 }],
      [
        'settle_rider_week_with_penalties',
        {
          p_rider_id: riderId,
          p_week_start: '2026-11-02',
          p_week_end: '2026-11-08',
          p_total_deliveries: 1,
          p_total_earnings: 999,
          p_total_bonus: 0,
          p_notes: 'anon-probe',
        },
      ],
      ['claim_webhook_event', { p_event_id: `evt_anon_${uniqueSuffix()}`, p_event_type: 'payment.captured', p_payload: null }],
      ['verify_order_pickup_code', { p_order_id: orderId, p_rider_id: riderId }],
      ['verify_order_pickup_code_v2', { p_order_id: orderId, p_rider_id: riderId }],
      ['dispatch_order_pickup', { p_order_id: orderId, p_dispatched_by: 'anon-probe' }],
      ['dispatch_order_pickup_v2', { p_order_id: orderId, p_dispatched_by: 'anon-probe' }],
      ['accept_second_order_batch_v2', acceptBatchBaseArgs],
      ['accept_second_order_batch_v2_core', acceptBatchArgsWithSoloMetrics],
      ['accept_second_order_batch_v3', acceptBatchArgsWithSoloMetrics],
      ['report_pickup_issue_v2', { p_order_id: orderId, p_rider_id: riderId }],
      ['cancel_order_batch_cleanup_v2', { p_order_id: orderId }],
      ['purge_old_rider_locations', undefined],
    ];

    for (const [fn, args] of probes) {
      const result = args === undefined ? await supabaseAnon.rpc(fn) : await supabaseAnon.rpc(fn, args);
      const { error } = result;
      expect(error, `${fn} must deny anon`).not.toBeNull();
      expect(denialText(error), `${fn}: ${denialText(error)}`).toMatch(DENIAL);
    }

    const { data: riderAfter } = await supabaseAdmin
      .from('riders')
      .select('total_earnings, total_settled')
      .eq('id', riderId)
      .single();
    expect(Number(riderAfter?.total_earnings ?? 0)).toBe(0);
    expect(Number(riderAfter?.total_settled ?? 0)).toBe(0);
  });

  it('denies anon purge_old_rider_locations and preserves stale rows', async () => {
    const staleCreatedAt = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
    const { data: stale, error: seedError } = await supabaseAdmin
      .from('rider_locations')
      .insert({
        rider_id: riderId,
        lat: 24.807,
        lng: 85.022,
        location: { lat: 24.807, lng: 85.022, tag: `${TAG}-STALE` },
        created_at: staleCreatedAt,
      })
      .select('id')
      .single();
    if (seedError || !stale) {
      throw new Error(`[integration] seed stale rider_locations: ${seedError?.message ?? 'no row'}`);
    }

    try {
      const { error } = await supabaseAnon.rpc('purge_old_rider_locations');
      expect(error, 'purge_old_rider_locations must deny anon').not.toBeNull();
      expect(denialText(error), denialText(error)).toMatch(DENIAL);

      const { data: stillThere, error: readError } = await supabaseAdmin
        .from('rider_locations')
        .select('id')
        .eq('id', stale.id)
        .maybeSingle();
      expect(readError).toBeNull();
      expect(stillThere?.id).toBe(stale.id);
    } finally {
      await supabaseAdmin.from('rider_locations').delete().eq('id', stale.id);
      const { count } = await supabaseAdmin
        .from('rider_locations')
        .select('id', { count: 'exact', head: true })
        .eq('id', stale.id);
      expect(count ?? 0).toBe(0);
    }
  });
});
