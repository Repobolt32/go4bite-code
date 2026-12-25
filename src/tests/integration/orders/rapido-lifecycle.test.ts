import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

import {
  acceptOrder as acceptOrderByOwner,
  bookForRapido,
  dispatchOrder,
  markDeliveredByOwner,
  markFoodReady,
  unbookRapido,
} from '@/app/actions/ownerActions';
import {
  acceptOrder as acceptOrderByRider,
  getOffersForRider,
} from '@/app/actions/riderActions.server';
import { createRapidoDropUrl } from '@/app/actions/rapidoDropActions';
import { verifyRapidoDropToken } from '@/lib/rapidoDropToken';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-RAPIDO-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('90');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'preparing',
    createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    distanceKm: 3,
    durationSeconds: 900,
    lat: 24.81,
    lng: 85.01,
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

describe('Rapido booking, unbooking, rider pool, and dispatch lifecycle', () => {
  beforeAll(() => {
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
  });

  afterEach(async () => {
    integrationRequest.reset();
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const riderId of createdRiderIds.splice(0)) {
      await deleteRider(riderId);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    for (const riderId of createdRiderIds) await deleteRider(riderId);
    for (const phone of phones) await deleteCustomerByPhones([phone]);
  });

  it('bookForRapido sets rapido_booked_at on preparing/ready unassigned order and rejects invalid states', async () => {
    const prepId = await newOrder({ orderStatus: 'preparing', riderId: null });
    const confirmedId = await newOrder({ orderStatus: 'confirmed', riderId: null });
    const rider = await createRider({
      name: `${TAG} Rider`,
      phone: uniquePhone('91'),
      isOnline: true,
      isActive: true,
      currentLocation: { lat: 24.81, lng: 85.01 },
    });
    createdRiderIds.push(rider.id);
    const assignedId = await newOrder({ orderStatus: 'ready', riderId: rider.id });

    await signInAdmin();

    // Reject confirmed & rider-assigned
    expect((await bookForRapido(confirmedId)).success).toBe(false);
    expect((await bookForRapido(assignedId)).success).toBe(false);

    // Succeeds on preparing unassigned
    const booked = await bookForRapido(prepId);
    expect(booked.success, booked.success ? '' : booked.error).toBe(true);
    const rowAfterBook = await supabaseAdmin
      .from('orders')
      .select('rapido_booked_at')
      .eq('id', prepId)
      .single();
    expect(rowAfterBook.data?.rapido_booked_at).toBeTruthy();

    // Rejects duplicate booking
    const dup = await bookForRapido(prepId);
    expect(dup.success).toBe(false);
  });

  it('excludes Rapido-booked orders from rider availability & acceptOrder, and restores eligibility after unbookRapido', async () => {
    const orderId = await newOrder({ orderStatus: 'ready', riderId: null });
    const rider = await createRider({
      name: `${TAG} PoolRider`,
      phone: uniquePhone('92'),
      isOnline: true,
      isActive: true,
      currentLocation: { lat: 24.81, lng: 85.01 },
    });
    createdRiderIds.push(rider.id);
    const riderToken = await mintRiderToken(rider);

    await signInAdmin();

    // Before booking: order is in rider offers
    const offersBefore = await getOffersForRider(riderToken);
    expect(offersBefore.success).toBe(true);
    expect(offersBefore.data?.some((o) => o.id === orderId)).toBe(true);

    // Book for Rapido: excluded from offers and rider accept fails
    expect((await bookForRapido(orderId)).success).toBe(true);
    const offersBooked = await getOffersForRider(riderToken);
    expect(offersBooked.success).toBe(true);
    expect(offersBooked.data?.some((o) => o.id === orderId)).toBe(false);
    const riderAcceptBooked = await acceptOrderByRider(riderToken, orderId, rider.id);
    expect(riderAcceptBooked.success).toBe(false);

    // Unbook: cleared in DB and back in rider offers
    const unbooked = await unbookRapido(orderId);
    expect(unbooked.success).toBe(true);
    const rowAfterUnbook = await supabaseAdmin
      .from('orders')
      .select('rapido_booked_at')
      .eq('id', orderId)
      .single();
    expect(rowAfterUnbook.data?.rapido_booked_at).toBeNull();

    const offersAfterUnbook = await getOffersForRider(riderToken);
    expect(offersAfterUnbook.success).toBe(true);
    expect(offersAfterUnbook.data?.some((o) => o.id === orderId)).toBe(true);
  });

  it('dispatches a booked ready order, closes pickup code, blocks unbook after OFD, and allows markDeliveredByOwner', async () => {
    const orderId = await newOrder({ orderStatus: 'confirmed', riderId: null });
    await signInAdmin();

    // Accept -> Preparing -> Book Rapido -> Drop URL valid -> Food Ready -> Dispatch -> Unbook rejected -> Delivered
    expect((await acceptOrderByOwner(orderId)).success).toBe(true);
    expect((await bookForRapido(orderId)).success).toBe(true);

    const dropRes = await createRapidoDropUrl(orderId);
    expect(dropRes.success).toBe(true);
    if (dropRes.success && dropRes.data) {
      const token = dropRes.data.url.split('/drop/')[1];
      expect(await verifyRapidoDropToken(token)).toEqual({ valid: true, orderId });
      const ttlMs = new Date(dropRes.data.expiresAt).getTime() - Date.now();
      expect(ttlMs).toBeGreaterThan(25 * 60_000);
      expect(ttlMs).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    }

    expect((await markFoodReady(orderId)).success).toBe(true);
    const dispatched = await dispatchOrder(orderId);
    expect(dispatched.success).toBe(true);

    const ofdRow = await supabaseAdmin
      .from('orders')
      .select('order_status, rapido_booked_at, manual_dispatch, pickup_otp_verified_at')
      .eq('id', orderId)
      .single();
    expect(ofdRow.data?.order_status).toBe('out_for_delivery');
    expect(ofdRow.data?.rapido_booked_at).toBeTruthy();
    expect(ofdRow.data?.manual_dispatch).toBe(true);
    expect(ofdRow.data?.pickup_otp_verified_at).toBeTruthy();

    const { data: pickupRow } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('closed_at')
      .eq('order_id', orderId)
      .maybeSingle();
    expect(pickupRow?.closed_at).toBeTruthy();

    // Unbook after OFD rejects and leaves flag intact
    const unbookAfterOfd = await unbookRapido(orderId);
    expect(unbookAfterOfd.success).toBe(false);
    const stillBooked = await supabaseAdmin
      .from('orders')
      .select('rapido_booked_at')
      .eq('id', orderId)
      .single();
    expect(stillBooked.data?.rapido_booked_at).toBeTruthy();

    // Owner marks delivered
    const delivered = await markDeliveredByOwner(orderId);
    expect(delivered.success).toBe(true);
    const finalOrder = await getOrder(orderId);
    expect(finalOrder.order_status).toBe('delivered');
    expect(finalOrder.delivered_at).toBeTruthy();
  });
});
