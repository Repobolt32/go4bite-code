import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  declareCustomerUnavailable,
  getCustomerUnavailableCaseReview,
  getRiderCustomerUnavailableCase,
  getRiderCustomerUnavailableEvidenceUrl,
  recordCustomerArrival,
  recordCustomerCallAttempt,
  startCustomerUnavailableWait,
  uploadCustomerUnavailableEvidence,
} from '@/app/actions/customerUnavailableActions';
import { getTodayCancelledOrders } from '@/app/actions/adminActions';
import { CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET } from '@/lib/customerUnavailable';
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
  supabaseAnon,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';
import {
  CU_BUCKET,
  PNG_BYTES,
  elapseWait,
  evidenceForm,
  getAttempts,
  getCaseByOrder,
  getOutboxAlert,
  pastIso,
  pngFile,
  removeStorageObjectsForOrders,
  setRiderAt,
  listStorageFolder,
  storageObjectInfo,
} from './helpers';

const TAG = `IT-CU-EV-${uniqueSuffix()}`;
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
    riderEarning: 52,
    riderBasePay: 40,
    riderReturnPay: 8,
    riderPeakPay: 4,
    pickupOtpVerifiedAt: new Date().toISOString(),
    whatsappOptIn: false,
    createdAt: pastIso(10),
    ...overrides,
  });
  createdOrderIds.push(id);
  return { id, phone };
}

async function setCancellationFee(fee: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('restaurant_settings')
    .update({ cancellation_fee: fee })
    .eq('id', 1);
  if (error) throw new Error(`[integration] set cancellation fee: ${error.message}`);
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function startCase(orderId: string, riderId: string, token: string): Promise<string> {
  await setRiderAt(riderId, DEST.lat, DEST.lng, 0);
  const arrival = await recordCustomerArrival(token, orderId, riderId);
  expect(arrival.success, arrival.success ? '' : arrival.error).toBe(true);
  const first = await recordCustomerCallAttempt(token, orderId, riderId);
  expect(first.success, first.success ? '' : first.error).toBe(true);
  const start = await startCustomerUnavailableWait(token, orderId, riderId);
  expect(start.success, start.success ? '' : start.error).toBe(true);
  return start.data?.caseId ?? '';
}

async function declarableOrder(riderId: string, token: string): Promise<string> {
  const { id } = await newOrder(riderId);
  const caseId = await startCase(id, riderId, token);
  await elapseWait(id, 8);
  const second = await recordCustomerCallAttempt(token, id, riderId);
  expect(second.success, second.success ? '' : second.error).toBe(true);
  const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, id, riderId, pngFile()));
  expect(upload.success, upload.success ? '' : upload.error).toBe(true);
  expect(upload.data?.caseId).toBe(caseId);
  return id;
}

describe('customer unavailable evidence and review #239 against hosted DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    await supabaseAdmin.from('restaurant_settings').update({ cancellation_fee: 0 }).eq('id', 1);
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

  it('keeps evidence in a private bucket and denies unauthenticated object access', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id);
    await startCase(orderId, rider.id, token);
    await elapseWait(orderId, 8);

    const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, rider.id));
    expect(upload.success, upload.success ? '' : upload.error).toBe(true);

    const { data: bucket, error: bucketError } = await supabaseAdmin.storage.getBucket(
      CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET,
    );
    expect(bucketError).toBeNull();
    expect(bucket?.public).toBe(false);

    const row = await getCaseByOrder(orderId);
    const path = row?.evidence_object_path ?? '';
    expect(path).toMatch(/^customer-unavailable\//);
    const stored = await storageObjectInfo(path);
    expect(stored.exists).toBe(true);
    expect(stored.bytes).toEqual(PNG_BYTES);

    expect(row?.evidence_object_path).toBe(path);
    expect(row?.evidence_content_type).toBe('image/png');
    expect(row?.evidence_size).toBe(PNG_BYTES.length);
    expect(row?.evidence_uploaded_by).toBe(rider.id);
    expect(row?.evidence_uploaded_at).toBeTruthy();
    expect(row?.evidence_purged_at).toBeNull();

    // Anonymous client cannot read, sign or upload to the private bucket.
    const anonDownload = await supabaseAnon.storage.from(CU_BUCKET).download(path);
    expect(anonDownload.error ?? anonDownload.data).toBeTruthy();
    expect(anonDownload.data).toBeNull();
    const anonSigned = await supabaseAnon.storage.from(CU_BUCKET).createSignedUrl(path, 60);
    expect(anonSigned.error).toBeTruthy();
    const anonUpload = await supabaseAnon.storage
      .from(CU_BUCKET)
      .upload(`customer-unavailable/${orderId}/anon/probe.png`, PNG_BYTES, {
        contentType: 'image/png',
      });
    expect(anonUpload.error).toBeTruthy();

    const publicUrl = supabaseAdmin.storage.from(CU_BUCKET).getPublicUrl(path).data.publicUrl;
    const direct = await fetch(publicUrl);
    expect(direct.ok).toBe(false);
  });

  it('validates upload preconditions, rider ownership, type, extension, magic bytes and size', async () => {
    const rider = await newRider();
    const other = await newRider();
    const token = await mintRiderToken(rider);
    const otherToken = await mintRiderToken(other);
    const { id: orderId } = await newOrder(rider.id);
    const caseId = await startCase(orderId, rider.id, token);
    const folder = `customer-unavailable/${orderId}/${caseId}`;

    // Before the 7-minute wait elapses: refused and nothing stored.
    const early = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, rider.id));
    expect(early.success).toBe(false);
    expect(early.reason).toBe('wait_not_elapsed');
    expect(early.error).toContain('7-minute wait');
    expect((await getCaseByOrder(orderId))?.evidence_object_path).toBeNull();
    expect(await listStorageFolder(folder)).toEqual([]);

    await elapseWait(orderId, 8);

    // Other rider (valid session for own id) and mismatched token are refused.
    const otherUpload = await uploadCustomerUnavailableEvidence(
      evidenceForm(otherToken, orderId, other.id),
    );
    expect(otherUpload.success).toBe(false);
    expect(otherUpload.error).toBe('Not your order');
    const mismatch = await uploadCustomerUnavailableEvidence(
      evidenceForm(otherToken, orderId, rider.id),
    );
    expect(mismatch.success).toBe(false);
    expect(mismatch.error).toContain('Unauthorized');

    // Missing file / bad declared type / bad extension / fake bytes / oversized.
    const noFileForm = evidenceForm(token, orderId, rider.id);
    noFileForm.delete('file');
    const noFile = await uploadCustomerUnavailableEvidence(noFileForm);
    expect(noFile.success).toBe(false);
    expect(noFile.error).toBe('No file provided');

    const badTypeFile = new File([PNG_BYTES], 'evidence.png', { type: 'image/gif' });
    const badType = await uploadCustomerUnavailableEvidence(
      evidenceForm(token, orderId, rider.id, badTypeFile),
    );
    expect(badType.success).toBe(false);
    expect(badType.error).toContain('Invalid file type');

    const badExtFile = new File([PNG_BYTES], 'evidence.gif', { type: 'image/png' });
    const badExt = await uploadCustomerUnavailableEvidence(
      evidenceForm(token, orderId, rider.id, badExtFile),
    );
    expect(badExt.success).toBe(false);
    expect(badExt.error).toContain('Invalid file extension');

    const fakeFile = new File([new TextEncoder().encode('not an image')], 'evidence.png', {
      type: 'image/png',
    });
    const fake = await uploadCustomerUnavailableEvidence(
      evidenceForm(token, orderId, rider.id, fakeFile),
    );
    expect(fake.success).toBe(false);
    expect(fake.error).toContain('Invalid image content');

    const bigFile = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.png', {
      type: 'image/png',
    });
    const big = await uploadCustomerUnavailableEvidence(
      evidenceForm(token, orderId, rider.id, bigFile),
    );
    expect(big.success).toBe(false);
    expect(big.error).toContain('Image too large');

    // Invalid order id and order without any case.
    const badOrder = await uploadCustomerUnavailableEvidence(evidenceForm(token, 'not-a-uuid', rider.id));
    expect(badOrder.success).toBe(false);
    expect(badOrder.error).toBe('Invalid order ID');

    const plainRider = await newRider();
    const plainToken = await mintRiderToken(plainRider);
    const { id: noCaseOrder } = await newOrder(plainRider.id);
    const noCase = await uploadCustomerUnavailableEvidence(
      evidenceForm(plainToken, noCaseOrder, plainRider.id),
    );
    expect(noCase.success).toBe(false);
    expect(noCase.error).toBe('Start the customer-unavailable wait first');

    // Every refusal left the case metadata and private bucket untouched.
    const row = await getCaseByOrder(orderId);
    expect(row?.evidence_object_path).toBeNull();
    expect(row?.evidence_content_type).toBeNull();
    expect(row?.evidence_size).toBeNull();
    expect(row?.evidence_uploaded_at).toBeNull();
    expect(await listStorageFolder(folder)).toEqual([]);
  });

  it('uploads cropped evidence at the keyed path and issues signed URLs only to the case rider and admin owner', async () => {
    const rider = await newRider();
    const other = await newRider();
    const token = await mintRiderToken(rider);
    const otherToken = await mintRiderToken(other);
    const { id: orderId } = await newOrder(rider.id);
    const caseId = await startCase(orderId, rider.id, token);
    await elapseWait(orderId, 8);
    const second = await recordCustomerCallAttempt(token, orderId, rider.id);
    expect(second.success).toBe(true);

    const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, rider.id));
    expect(upload.success, upload.success ? '' : upload.error).toBe(true);
    expect(upload.data?.caseId).toBe(caseId);

    const row = await getCaseByOrder(orderId);
    const path = row?.evidence_object_path ?? '';
    expect(path).toMatch(/^customer-unavailable\//);
    const stored = await storageObjectInfo(path);
    expect(stored.exists).toBe(true);
    expect(stored.bytes).toEqual(PNG_BYTES);
    expect(row?.evidence_object_path).toBe(path);
    expect(row?.evidence_content_type).toBe('image/png');
    expect(row?.evidence_size).toBe(PNG_BYTES.length);
    expect(row?.evidence_uploaded_by).toBe(rider.id);
    expect(row?.evidence_uploaded_at).toBeTruthy();
    expect(row?.evidence_purged_at).toBeNull();
    expect((await getAttempts(orderId)).length).toBe(2);
    const alert = await getOutboxAlert(orderId);
    expect(alert?.status).toBe('pending');

    // Assigned rider: case view and short-lived signed URL work.
    const view = await getRiderCustomerUnavailableCase(token, orderId);
    expect(view.success, view.success ? '' : view.error).toBe(true);
    expect(view.data?.evidence).toMatchObject({
      available: true,
      purged: false,
      content_type: 'image/png',
      size: PNG_BYTES.length,
      signed_url_expires_in: 60,
    });
    expect(view.data?.evidence.signed_url).toBeTruthy();
    expect(view.data?.attempts).toHaveLength(2);
    expect(view.data?.alert.state).toBe('queued');

    const riderUrl = await getRiderCustomerUnavailableEvidenceUrl(token, orderId);
    expect(riderUrl.success, riderUrl.success ? '' : riderUrl.error).toBe(true);
    expect(riderUrl.data?.expiresIn).toBe(60);
    expect(riderUrl.data?.url).toBeTruthy();
    const signedRes = await fetch(riderUrl.data!.url);
    expect(signedRes.ok).toBe(true);
    expect(new Uint8Array(await signedRes.arrayBuffer())).toEqual(PNG_BYTES);

    // Other rider / anonymous / invalid input cannot obtain the evidence.
    const otherUrl = await getRiderCustomerUnavailableEvidenceUrl(otherToken, orderId);
    expect(otherUrl.success).toBe(false);
    expect(otherUrl.error).toBe('Not authorized');
    const otherView = await getRiderCustomerUnavailableCase(otherToken, orderId);
    expect(otherView.success).toBe(false);
    expect(otherView.error).toBe('Not authorized');
    const unauthUrl = await getRiderCustomerUnavailableEvidenceUrl('', orderId);
    expect(unauthUrl.success).toBe(false);
    const badIdUrl = await getRiderCustomerUnavailableEvidenceUrl(token, 'not-a-uuid');
    expect(badIdUrl.success).toBe(false);
    expect(badIdUrl.error).toBe('Invalid order ID');

    // Admin owner review requires auth and returns a short-lived signed URL.
    const anonReview = await getCustomerUnavailableCaseReview(orderId);
    expect(anonReview.success).toBe(false);
    await signInAdmin();
    const review = await getCustomerUnavailableCaseReview(orderId);
    expect(review.success, review.success ? '' : review.error).toBe(true);
    expect(review.data?.evidence).toMatchObject({
      available: true,
      purged: false,
      content_type: 'image/png',
      size: PNG_BYTES.length,
      signed_url_expires_in: 60,
    });
    expect(review.data?.evidence.signed_url).toBeTruthy();
    const ownerSigned = await fetch(review.data!.evidence.signed_url!);
    expect(ownerSigned.ok).toBe(true);
    expect(new Uint8Array(await ownerSigned.arrayBuffer())).toEqual(PNG_BYTES);

    const keys = (review.data?.timeline ?? []).map((e) => e.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'arrival',
        'call_attempt_1',
        'call_attempt_2',
        'wait_started',
        'wait_expired',
        'evidence_uploaded',
      ]),
    );
    expect(keys).not.toContain('declared');
    expect(review.data?.attempts).toHaveLength(2);
    expect(review.data?.alert.state).toBe('queued');
    expect(review.data?.financial).toMatchObject({
      totalAmount: 500,
      deliveryFee: 40,
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderEarning: 52,
      riderBasePay: 40,
      riderReturnPay: 8,
      riderPeakPay: 4,
      returnStatus: null,
    });

    // Admin-only dispute actions reject unauthenticated callers.
    integrationRequest.clearCookie('admin_session');
    const unauthReview = await getCustomerUnavailableCaseReview(orderId);
    expect(unauthReview.success).toBe(false);
  });

  it('shows the full owner timeline, alert status, financial outcome and source label after declaration', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const orderId = await declarableOrder(rider.id, token);

    const declared = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(declared.success, declared.success ? '' : declared.error).toBe(true);
    expect(declared.data?.refundAmount).toBe(440);
    expect(declared.data?.alreadyDeclared).toBe(false);

    // Uploading again after closure is refused and preserves existing metadata.
    const before = await getCaseByOrder(orderId);
    const lateUpload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, rider.id));
    expect(lateUpload.success).toBe(false);
    expect(lateUpload.error).toBe('This customer-unavailable case is already closed');
    expect((await getCaseByOrder(orderId))?.evidence_object_path).toBe(before?.evidence_object_path);
    expect((await storageObjectInfo(before!.evidence_object_path!)).exists).toBe(true);

    const tokenAfter = await mintRiderToken(rider);
    const riderCase = await getRiderCustomerUnavailableCase(tokenAfter, orderId);
    expect(riderCase.success, riderCase.success ? '' : riderCase.error).toBe(true);
    expect(riderCase.data).toMatchObject({
      status: 'declared',
      outcome: 'customer_unavailable',
      disputeStatus: 'none',
    });
    expect(riderCase.data?.evidence.available).toBe(true);
    expect(riderCase.data?.evidence.signed_url).toBeTruthy();
    expect(riderCase.data?.evidence.signed_url_expires_in).toBe(60);

    await signInAdmin();
    const review = await getCustomerUnavailableCaseReview(orderId);
    expect(review.success, review.success ? '' : review.error).toBe(true);
    const data = review.data!;
    expect(data.status).toBe('declared');
    expect(data.outcome).toBe('customer_unavailable');
    expect(data.declaredAt).toBeTruthy();
    expect(data.resolvedAt).toBeTruthy();
    expect(data.disputeStatus).toBe('none');
    expect(data.attempts).toHaveLength(2);
    expect(data.alert).toMatchObject({ status: 'pending', state: 'queued', attempts: 0 });

    const keys = data.timeline.map((e) => e.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'arrival',
        'call_attempt_1',
        'call_attempt_2',
        'wait_started',
        'wait_expired',
        'evidence_uploaded',
        'declared',
      ]),
    );
    const sorted = data.timeline.every((event, index, arr) => {
      if (index === 0) return true;
      const prev = arr[index - 1].at ? Date.parse(arr[index - 1].at as string) : -Infinity;
      const cur = event.at ? Date.parse(event.at) : Infinity;
      return prev <= cur;
    });
    expect(sorted).toBe(true);

    expect(data.evidence).toMatchObject({
      available: true,
      purged: false,
      content_type: 'image/png',
      size: PNG_BYTES.length,
      signed_url_expires_in: 60,
    });
    expect(data.evidence.signed_url).toBeTruthy();
    expect(data.financial).toMatchObject({
      totalAmount: 500,
      deliveryFee: 40,
      refundAmount: 440,
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      refundStatus: 'none',
      cancellationStage: 3,
      riderEarning: 40,
      riderBasePay: 40,
      riderReturnPay: 0,
      riderPeakPay: 0,
      returnStatus: 'pending',
      returnLegEarning: 30,
    });
    expect(data.financial.returnCreatedAt).toBeTruthy();

    // Cancelled-order reads expose the rider-reported source code that maps to
    // the "Customer unavailable (rider-reported)" label in the cancelled list.
    const cancelled = await getTodayCancelledOrders();
    const cancelledRow = cancelled.find((o) => o.id === orderId);
    expect(cancelledRow).toBeTruthy();
    expect(cancelledRow?.order_status).toBe('cancelled');
    expect(cancelledRow?.cancelled_by).toBe('customer_unreachable');
    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancel_reason).toBe('Customer unavailable after arrival');
    expect(order.cancellation_stage).toBe(3);
    expect(Number(order.cancellation_refund_amount)).toBe(440);
    expect(order.payment_status).toBe('pending');
    expect((await getCaseByOrder(orderId))?.status).toBe('declared');
  });
});
