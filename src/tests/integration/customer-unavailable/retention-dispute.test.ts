import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  closeCustomerUnavailableDispute,
  getCustomerUnavailableCaseReview,
  getRiderCustomerUnavailableCase,
  getRiderCustomerUnavailableEvidenceUrl,
  openCustomerUnavailableDispute,
  recordCustomerArrival,
  recordCustomerCallAttempt,
  startCustomerUnavailableWait,
  uploadCustomerUnavailableEvidence,
} from '@/app/actions/customerUnavailableActions';
import { purgeExpiredCustomerUnavailableEvidence } from '@/lib/customerUnavailableRetention';
import { resetRateLimits } from '@/lib/rateLimit';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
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
import {
  PNG_BYTES,
  elapseWait,
  evidenceForm,
  getCaseByOrder,
  pastIso,
  patchOrder,
  removeStorageObjectsForOrders,
  listStorageFolder,
  setRiderAt,
  storageObjectInfo,
} from './helpers';

const TAG = `IT-CU-RET-${uniqueSuffix()}`;
const REST = getRestoCoordinates();
const DEST = { lat: REST.lat + 0.002, lng: REST.lng };

let restoreBaseline: () => Promise<void>;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function newRider() {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
    currentLocation: DEST,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(
  riderId: string,
  overrides: Partial<SeedOrderInput> = {},
): Promise<{ id: string; phone: string }> {
  const phone = uniquePhone('79');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'out_for_delivery',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 500,
    deliveryFee: 40,
    distanceKm: 2.5,
    durationSeconds: 900,
    lat: DEST.lat,
    lng: DEST.lng,
    items: [{ name: 'Probe Dish', price: 460, quantity: 1 }],
    riderId,
    riderEarning: 40,
    riderBasePay: 40,
    riderReturnPay: 0,
    riderPeakPay: 0,
    pickupOtpVerifiedAt: new Date().toISOString(),
    whatsappOptIn: false,
    createdAt: pastIso(10),
    ...overrides,
  });
  createdOrderIds.push(id);
  return { id, phone };
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function patchCase(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin
    .from('customer_unavailable_cases')
    .update(patch)
    .eq('order_id', orderId);
  if (error) throw new Error(`[integration] patch case ${orderId}: ${error.message}`);
}

async function caseWithEvidence(
  riderId: string,
  token: string,
): Promise<{ orderId: string; caseId: string; path: string }> {
  const { id: orderId } = await newOrder(riderId);
  await setRiderAt(riderId, DEST.lat, DEST.lng, 0);
  const arrival = await recordCustomerArrival(token, orderId, riderId);
  expect(arrival.success, arrival.success ? '' : arrival.error).toBe(true);
  const attempt = await recordCustomerCallAttempt(token, orderId, riderId);
  expect(attempt.success, attempt.success ? '' : attempt.error).toBe(true);
  const start = await startCustomerUnavailableWait(token, orderId, riderId);
  expect(start.success, start.success ? '' : start.error).toBe(true);
  const caseId = start.data?.caseId ?? '';
  await elapseWait(orderId, 8);
  const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, riderId));
  expect(upload.success, upload.success ? '' : upload.error).toBe(true);
  const row = await getCaseByOrder(orderId);
  const path = row?.evidence_object_path ?? '';
  expect(path).toMatch(/^customer-unavailable\//);
  return { orderId, caseId, path };
}

async function resolveCase(orderId: string, daysAgo: number): Promise<void> {
  await patchOrder(orderId, { order_status: 'delivered', delivered_at: new Date().toISOString() });
  await patchCase(orderId, { resolved_at: pastIso(daysAgo * 24 * 60) });
}

async function listExpiredIds(): Promise<Set<string>> {
  const { data, error } = await supabaseAdmin.rpc('list_expired_customer_unavailable_evidence', {
    p_limit: 200,
  });
  if (error) throw new Error(`[integration] list expired evidence: ${error.message}`);
  const rows = (Array.isArray(data) ? data : []) as Array<{ case_id: string }>;
  return new Set(rows.map((r) => r.case_id));
}

describe('customer unavailable retention and disputes #240 against hosted DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    await removeStorageObjectsForOrders(createdOrderIds);
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
    for (const riderId of createdRiderIds.splice(0)) {
      await deleteRider(riderId);
    }
  });

  afterAll(async () => {
    await restoreBaseline?.();
  }, 60_000);

  it('purges only DB-clock-eligible evidence, removes objects, clears paths, keeps rows/history and is idempotent', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);

    const eligible8d = await caseWithEvidence(rider.id, token);
    await resolveCase(eligible8d.orderId, 8);

    const declared8d = await caseWithEvidence(rider.id, token);
    await resolveCase(declared8d.orderId, 8);
    await patchCase(declared8d.orderId, {
      status: 'declared',
      outcome: 'customer_unavailable',
      declared_at: pastIso(8 * 24 * 60),
      resolved_at: pastIso(8 * 24 * 60),
    });

    const recent6d = await caseWithEvidence(rider.id, token);
    await resolveCase(recent6d.orderId, 6);
    const recentBefore = await getCaseByOrder(recent6d.orderId);

    const openDispute = await caseWithEvidence(rider.id, token);
    await resolveCase(openDispute.orderId, 8);
    await patchCase(openDispute.orderId, {
      dispute_status: 'open',
      dispute_opened_at: pastIso(2 * 24 * 60),
      dispute_closed_at: null,
    });

    const closedYesterday = await caseWithEvidence(rider.id, token);
    await resolveCase(closedYesterday.orderId, 10);
    await patchCase(closedYesterday.orderId, {
      dispute_status: 'closed',
      dispute_opened_at: pastIso(12 * 24 * 60),
      dispute_closed_at: pastIso(24 * 60),
    });

    const closed8d = await caseWithEvidence(rider.id, token);
    await resolveCase(closed8d.orderId, 12);
    await patchCase(closed8d.orderId, {
      dispute_status: 'closed',
      dispute_opened_at: pastIso(14 * 24 * 60),
      dispute_closed_at: pastIso(8 * 24 * 60),
    });

    const missingObject = await caseWithEvidence(rider.id, token);
    await resolveCase(missingObject.orderId, 8);
    const { error: removeError } = await supabaseAdmin.storage
      .from('customer-unavailable-evidence')
      .remove([missingObject.path]);
    expect(removeError).toBeNull();
    expect((await storageObjectInfo(missingObject.path)).exists).toBe(false);

    const activeCase = await caseWithEvidence(rider.id, token);

    // Race case: listed as expired, then a dispute opens before the mark RPC.
    const raceOpened = await caseWithEvidence(rider.id, token);
    await resolveCase(raceOpened.orderId, 8);

    const listedBefore = await listExpiredIds();
    expect(listedBefore.has(eligible8d.caseId)).toBe(true);
    expect(listedBefore.has(declared8d.caseId)).toBe(true);
    expect(listedBefore.has(closed8d.caseId)).toBe(true);
    expect(listedBefore.has(missingObject.caseId)).toBe(true);
    expect(listedBefore.has(raceOpened.caseId)).toBe(true);
    expect(listedBefore.has(recent6d.caseId)).toBe(false);
    expect(listedBefore.has(openDispute.caseId)).toBe(false);
    expect(listedBefore.has(closedYesterday.caseId)).toBe(false);
    expect(listedBefore.has(activeCase.caseId)).toBe(false);

    await patchCase(raceOpened.orderId, {
      dispute_status: 'open',
      dispute_opened_at: new Date().toISOString(),
    });
    const { data: markData, error: markError } = await supabaseAdmin.rpc(
      'mark_customer_unavailable_evidence_purged',
      { p_case_id: raceOpened.caseId, p_expected_path: raceOpened.path },
    );
    expect(markError).toBeNull();
    const markRow = (Array.isArray(markData) ? markData[0] : markData) as { purged?: boolean };
    expect(markRow?.purged).toBe(false);
    const raceAfterMark = await getCaseByOrder(raceOpened.orderId);
    expect(raceAfterMark?.evidence_object_path).toBe(raceOpened.path);
    expect(raceAfterMark?.evidence_purged_at).toBeNull();
    expect((await storageObjectInfo(raceOpened.path)).exists).toBe(true);

    const factsBefore = await supabaseAdmin
      .from('rider_earnings')
      .select('id', { count: 'exact', head: true })
      .eq('rider_id', rider.id);
    expect(factsBefore.count).toBeGreaterThanOrEqual(1);

    const summary = await purgeExpiredCustomerUnavailableEvidence(200);
    expect(summary.failed).toBe(0);
    expect(summary.purged).toBeGreaterThanOrEqual(4);

    // Eligible evidence: object removed, path cleared, purge stamp set; metadata
    // and case/order/earnings history remain.
    for (const eligible of [eligible8d, declared8d, closed8d, missingObject]) {
      const after = await getCaseByOrder(eligible.orderId);
      expect(after).not.toBeNull();
      expect(after?.evidence_object_path).toBeNull();
      expect(after?.evidence_purged_at).toBeTruthy();
      expect(after?.evidence_content_type).toBe('image/png');
      expect(after?.evidence_size).toBe(PNG_BYTES.length);
      await expect
        .poll(async () => (await storageObjectInfo(eligible.path)).exists, { timeout: 5000 })
        .toBe(false);
    }
    const purged8 = await getCaseByOrder(eligible8d.orderId);
    expect(purged8?.status).toBe('resolved');
    expect(purged8?.outcome).toBe('delivered');
    expect(purged8?.resolved_at).toBeTruthy();
    expect((await getOrder(eligible8d.orderId)).order_status).toBe('delivered');
    const factsAfter = await supabaseAdmin
      .from('rider_earnings')
      .select('id', { count: 'exact', head: true })
      .eq('rider_id', rider.id);
    expect(factsAfter.count).toBe(factsBefore.count);
    expect(factsAfter.count).toBeGreaterThanOrEqual(1);
    const deliveryFact = await supabaseAdmin
      .from('rider_earnings')
      .select('id, source_kind, amount')
      .eq('order_id', eligible8d.orderId);
    expect(deliveryFact.data).toHaveLength(1);
    expect(deliveryFact.data?.[0]).toMatchObject({ source_kind: 'delivery' });

    // Ineligible evidence is untouched.
    for (const retained of [recent6d, openDispute, closedYesterday, activeCase, raceOpened]) {
      const after = await getCaseByOrder(retained.orderId);
      expect(after?.evidence_object_path).toBe(retained.path);
      expect(after?.evidence_purged_at).toBeNull();
      expect((await storageObjectInfo(retained.path)).exists).toBe(true);
    }
    expect((await getCaseByOrder(recent6d.orderId))?.resolved_at).toBe(
      recentBefore?.resolved_at,
    );
    expect((await getCaseByOrder(openDispute.orderId))?.dispute_status).toBe('open');
    expect((await getCaseByOrder(closedYesterday.orderId))?.dispute_status).toBe('closed');
    expect((await getCaseByOrder(closed8d.orderId))?.dispute_status).toBe('closed');

    // Owner review and rider access after purge: evidence unavailable, no signed URL.
    await signInAdmin();
    const review = await getCustomerUnavailableCaseReview(eligible8d.orderId);
    expect(review.success, review.success ? '' : review.error).toBe(true);
    expect(review.data?.evidence).toMatchObject({
      available: false,
      purged: true,
      signed_url: null,
      signed_url_expires_in: null,
    });
    expect(review.data?.evidence.purged_at).toBe(purged8?.evidence_purged_at);
    const reviewKeys = (review.data?.timeline ?? []).map((e) => e.key);
    expect(reviewKeys).toContain('evidence_purged');

    const riderView = await getRiderCustomerUnavailableCase(token, eligible8d.orderId);
    expect(riderView.success, riderView.success ? '' : riderView.error).toBe(true);
    expect(riderView.data?.evidence).toMatchObject({
      available: false,
      purged: true,
      signed_url: null,
    });
    const riderUrl = await getRiderCustomerUnavailableEvidenceUrl(token, eligible8d.orderId);
    expect(riderUrl.success).toBe(false);
    expect(riderUrl.error).toBe('Evidence not available');

    // Re-run is idempotent: purged rows are not re-listed and stamps do not move.
    const purgedAt = purged8?.evidence_purged_at;
    const listedAfter = await listExpiredIds();
    for (const eligible of [eligible8d, declared8d, closed8d, missingObject]) {
      expect(listedAfter.has(eligible.caseId)).toBe(false);
    }
    const summary2 = await purgeExpiredCustomerUnavailableEvidence(200);
    expect(summary2.failed).toBe(0);
    const again = await getCaseByOrder(eligible8d.orderId);
    expect(again?.evidence_purged_at).toBe(purgedAt);
    expect(again?.evidence_object_path).toBeNull();
    expect(again?.evidence_content_type).toBe('image/png');
    expect(listedAfter.has(recent6d.caseId)).toBe(false);
  });

  it('transitions disputes admin-only and idempotently and restarts the seven-day clock on close', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const target = await caseWithEvidence(rider.id, token);
    const targetFolder = target.path.split('/').slice(0, 3).join('/');
    const targetFilename = target.path.split('/').pop() ?? '';
    await resolveCase(target.orderId, 8);

    const noDispute = await caseWithEvidence(rider.id, token);

    // Unauthenticated callers are refused.
    const unauthOpen = await openCustomerUnavailableDispute(target.orderId);
    expect(unauthOpen.success).toBe(false);
    const unauthClose = await closeCustomerUnavailableDispute(target.orderId);
    expect(unauthClose.success).toBe(false);
    expect((await getCaseByOrder(target.orderId))?.dispute_status).toBe('none');

    await signInAdmin();
    const badOpen = await openCustomerUnavailableDispute('not-a-uuid');
    expect(badOpen.success).toBe(false);
    expect(badOpen.error).toBe('Invalid order ID');
    const badClose = await closeCustomerUnavailableDispute('not-a-uuid');
    expect(badClose.success).toBe(false);
    expect(badClose.error).toBe('Invalid order ID');

    const missingOpen = await openCustomerUnavailableDispute(randomUUID());
    expect(missingOpen.success).toBe(false);
    expect(missingOpen.reason).toBe('not_found');
    const missingClose = await closeCustomerUnavailableDispute(randomUUID());
    expect(missingClose.success).toBe(false);
    expect(missingClose.reason).toBe('not_found');

    // Nothing to close when no dispute exists.
    const noDisputeClose = await closeCustomerUnavailableDispute(noDispute.orderId);
    expect(noDisputeClose.success).toBe(false);
    expect(noDisputeClose.reason).toBe('dispute_not_open');
    expect((await getCaseByOrder(noDispute.orderId))?.dispute_status).toBe('none');

    // Eligible before dispute; opening pauses purge eligibility.
    expect((await listExpiredIds()).has(target.caseId)).toBe(true);
    const opened = await openCustomerUnavailableDispute(target.orderId);
    expect(opened.success, opened.success ? '' : opened.error).toBe(true);
    expect(opened.data?.disputeStatus).toBe('open');
    expect(opened.data?.disputeOpenedAt).toBeTruthy();
    expect(opened.data?.disputeClosedAt).toBeNull();
    const openedAt = opened.data?.disputeOpenedAt;
    expect((await listExpiredIds()).has(target.caseId)).toBe(false);

    const pausedPurge = await purgeExpiredCustomerUnavailableEvidence(200);
    expect(pausedPurge.failed).toBe(0);
    const pausedRow = await getCaseByOrder(target.orderId);
    expect(pausedRow?.evidence_object_path).toBe(target.path);
    expect(pausedRow?.evidence_purged_at).toBeNull();
    expect(await listStorageFolder(targetFolder)).toContain(targetFilename);

    // Opening twice is idempotent and keeps the original opened instant.
    const openedAgain = await openCustomerUnavailableDispute(target.orderId);
    expect(openedAgain.success).toBe(true);
    expect(openedAgain.data?.disputeStatus).toBe('open');
    expect(openedAgain.data?.disputeOpenedAt).toBe(openedAt);

    // Closing restarts the 7-day clock and is idempotent (never resets closed_at).
    const closed = await closeCustomerUnavailableDispute(target.orderId);
    expect(closed.success, closed.success ? '' : closed.error).toBe(true);
    expect(closed.data?.disputeStatus).toBe('closed');
    expect(closed.data?.disputeOpenedAt).toBe(openedAt);
    expect(closed.data?.disputeClosedAt).toBeTruthy();
    const closedAt = closed.data?.disputeClosedAt;
    expect((await listExpiredIds()).has(target.caseId)).toBe(false);

    const closedAgain = await closeCustomerUnavailableDispute(target.orderId);
    expect(closedAgain.success).toBe(true);
    expect(closedAgain.data?.disputeStatus).toBe('closed');
    expect(closedAgain.data?.disputeClosedAt).toBe(closedAt);

    const recentPurge = await purgeExpiredCustomerUnavailableEvidence(200);
    expect(recentPurge.failed).toBe(0);
    const recentRow = await getCaseByOrder(target.orderId);
    expect(recentRow?.evidence_object_path).toBe(target.path);
    expect(recentRow?.evidence_purged_at).toBeNull();
    expect(await listStorageFolder(targetFolder)).toContain(targetFilename);

    // Dispute closed yesterday is not eligible even though the case resolved long ago.
    await patchCase(target.orderId, {
      resolved_at: pastIso(12 * 24 * 60),
      dispute_closed_at: pastIso(24 * 60),
    });
    expect((await listExpiredIds()).has(target.caseId)).toBe(false);

    // Dispute closed more than 7 days ago becomes eligible and purges.
    await patchCase(target.orderId, { dispute_closed_at: pastIso(8 * 24 * 60) });
    expect((await listExpiredIds()).has(target.caseId)).toBe(true);
    const finalPurge = await purgeExpiredCustomerUnavailableEvidence(200);
    expect(finalPurge.failed).toBe(0);
    const purgedRow = await getCaseByOrder(target.orderId);
    expect(purgedRow?.evidence_object_path).toBeNull();
    expect(purgedRow?.evidence_purged_at).toBeTruthy();
    expect(purgedRow?.dispute_status).toBe('closed');
    await expect
      .poll(async () => (await storageObjectInfo(target.path)).exists, { timeout: 5000 })
      .toBe(false);

    // Reopening after close clears closed_at and records a fresh opened_at.
    const reopened = await openCustomerUnavailableDispute(target.orderId);
    expect(reopened.success, reopened.success ? '' : reopened.error).toBe(true);
    expect(reopened.data?.disputeStatus).toBe('open');
    expect(reopened.data?.disputeClosedAt).toBeNull();
    expect(Date.parse(String(reopened.data?.disputeOpenedAt))).toBeGreaterThanOrEqual(
      Date.parse(String(openedAt)),
    );

    const riderReopen = await getRiderCustomerUnavailableCase(token, target.orderId);
    expect(riderReopen.success, riderReopen.success ? '' : riderReopen.error).toBe(true);
    expect(riderReopen.data?.disputeStatus).toBe('open');
    expect(riderReopen.data?.evidence.purged).toBe(true);
  });
});
