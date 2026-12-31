import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelRiderSettlement,
  confirmRiderSettlement,
  getRiderSettlementOverview,
  getSettlementHistory,
  reserveRiderSettlement,
} from '@/app/actions/settlementActions';
import { getRiderEarningHistory } from '@/app/actions/riderActions.server';
import { readRiderEarningsHistory } from '@/lib/riderEarningsRead';
import { fetchUnappliedPenalties } from '@/lib/riderDashboardRead';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-LEDGER-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const createdReturnIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newRider() {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('84'),
    isOnline: true,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(riderId: string, overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('85');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'delivered',
    paymentStatus: 'paid',
    paymentMethod: 'cod',
    totalAmount: 200,
    deliveryFee: 40,
    riderId,
    riderEarning: 30,
    riderBasePay: 30,
    riderReturnPay: 0,
    riderPeakPay: 0,
    distanceKm: 3,
    deliveredAt: new Date().toISOString(),
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function newPenaltyReturn(riderId: string, penaltyAmount: number, orderOverrides: Partial<SeedOrderInput> = {}) {
  const orderId = await newOrder(riderId, {
    orderStatus: 'cancelled',
    cancellationStage: 3,
    riderEarning: 0,
    ...orderOverrides,
  });
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .insert({
      order_id: orderId,
      rider_id: riderId,
      status: 'returned',
      return_leg_earning: 0,
      penalty_amount: penaltyAmount,
      penalty_reason: `${TAG} penalty`,
      confirmed_at: new Date().toISOString(),
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`seed penalty return failed: ${error?.message ?? 'no row'}`);
  createdReturnIds.push(data.id as string);
  return data.id as string;
}

async function position(riderId: string) {
  const { data, error } = await supabaseAdmin.rpc('get_rider_settlement_position', {
    p_rider_id: riderId,
  });
  if (error) throw new Error(`position failed: ${error.message}`);
  return data as unknown as {
    outstanding_earnings: number;
    unapplied_penalties: number;
    debt_outstanding: number;
    cash_payable: number;
    pending: { id: string; cash_amount: number; status: string } | null;
    confirmed_paid_total: number;
    confirmed_payments_count: number;
  };
}

async function factsFor(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_earnings')
    .select('*')
    .eq('rider_id', riderId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`facts read failed: ${error.message}`);
  return data ?? [];
}

async function paymentsFor(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_payments')
    .select('*')
    .eq('rider_id', riderId);
  if (error) throw new Error(`payments read failed: ${error.message}`);
  return data ?? [];
}

async function riderRow(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_settled, outstanding_penalty_debt')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`rider row failed: ${error?.message ?? 'no row'}`);
  return data as { total_settled: number; outstanding_penalty_debt: number };
}

describe('spec #219 Phase 1 settlement ledger', () => {
  beforeAll(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    await signInAdmin();
    for (const id of createdOrderIds.splice(0)) await deleteOrder(id);
    for (const id of createdReturnIds.splice(0)) {
      await supabaseAdmin.from('order_returns').delete().eq('id', id);
    }
    for (const phone of phones.splice(0)) await deleteCustomerByPhones([phone]);
    for (const riderId of createdRiderIds.splice(0)) await deleteRider(riderId);
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    for (const riderId of createdRiderIds) await deleteRider(riderId);
  });

  it('#220 records one immutable delivery earning and settles it end to end', async () => {
    const rider = await newRider();
    const orderId = await newOrder(rider.id, { riderEarning: 45 });
    await signInAdmin();

    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      source_kind: 'delivery',
      source_id: orderId,
      rider_id: rider.id,
      amount: 45,
      base_pay: 30,
      return_pay: 0,
      peak_pay: 0,
    });

    const before = await position(rider.id);
    expect(Number(before.outstanding_earnings)).toBe(45);
    expect(Number(before.cash_payable)).toBe(45);

    const first = await reserveRiderSettlement({ riderId: rider.id, notes: `${TAG} settle` });
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    const pendingId = (first.data as { id: string }).id;

    // Second device / refresh sees the same pending reservation and no new payment.
    const second = await reserveRiderSettlement({ riderId: rider.id });
    expect(second.success).toBe(true);
    if (second.success) expect((second.data as { id: string }).id).toBe(pendingId);
    expect(await paymentsFor(rider.id)).toHaveLength(0);

    const resumed = await position(rider.id);
    expect(resumed.pending?.id).toBe(pendingId);
    expect(Number(resumed.cash_payable)).toBe(0);

    const confirmed = await confirmRiderSettlement({ settlementId: pendingId });
    expect(confirmed.success, confirmed.success ? '' : confirmed.error).toBe(true);
    const retry = await confirmRiderSettlement({ settlementId: pendingId });
    expect(retry.success, retry.success ? '' : retry.error).toBe(true);

    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(45);
    expect((await riderRow(rider.id)).total_settled).toBe(45);
    expect((await position(rider.id)).pending).toBeNull();
    expect(Number((await position(rider.id)).confirmed_paid_total)).toBe(45);

    // Both roles read the same confirmed payment through the shared position.
    const overview = await getRiderSettlementOverview();
    expect(overview.success, overview.success ? '' : overview.error).toBe(true);
    if (overview.success) {
      const row = (overview.data as Array<{ rider_id: string; period_confirmed_cash: number }>).find(
        (r) => r.rider_id === rider.id,
      );
      expect(row?.period_confirmed_cash).toBe(45);
    }
  });

  it('#220 retry after a committed confirmation whose response was lost returns the same payment', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 75, riderBasePay: 75 });
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pendingId = (reserve.data as { id: string }).id;

    // The database commits, but the caller never receives the response.
    const committed = await supabaseAdmin.rpc('confirm_rider_settlement', {
      p_settlement_id: pendingId,
    });
    expect(committed.error).toBeNull();
    expect(committed.data).toBeTruthy();

    const retry = await confirmRiderSettlement({ settlementId: pendingId });
    expect(retry.success, retry.success ? '' : retry.error).toBe(true);
    if (retry.success) {
      const snapshot = retry.data as { status: string; cash_amount: number };
      expect(snapshot.status).toBe('confirmed');
      expect(Number(snapshot.cash_amount)).toBe(75);
    }
    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(75);
    expect(Number((await riderRow(rider.id)).total_settled)).toBe(75);
  });

  it('#220 explicit cancel releases the reservation with no payment, and delayed confirm cannot apply', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 30 });
    await signInAdmin();

    const res = await reserveRiderSettlement({ riderId: rider.id });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const pendingId = (res.data as { id: string }).id;

    const cancelled = await cancelRiderSettlement({ settlementId: pendingId });
    expect(cancelled.success, cancelled.success ? '' : cancelled.error).toBe(true);
    expect(await paymentsFor(rider.id)).toHaveLength(0);
    const afterCancel = await position(rider.id);
    expect(Number(afterCancel.outstanding_earnings)).toBe(30);
    expect(afterCancel.pending).toBeNull();

    const lateConfirm = await confirmRiderSettlement({ settlementId: pendingId });
    expect(lateConfirm.success).toBe(false);
    expect(await paymentsFor(rider.id)).toHaveLength(0);

    // New reservation is possible after cancellation.
    const again = await reserveRiderSettlement({ riderId: rider.id });
    expect(again.success).toBe(true);
    if (again.success) expect((again.data as { id: string }).id).not.toBe(pendingId);
  });

  it('#220 concurrent confirmations and competing reservations record exactly one payment', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 60 });
    await signInAdmin();

    const [r1, r2] = await Promise.all([
      reserveRiderSettlement({ riderId: rider.id }),
      reserveRiderSettlement({ riderId: rider.id }),
    ]);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    if (!r1.success || !r2.success) return;
    expect((r1.data as { id: string }).id).toBe((r2.data as { id: string }).id);
    const pendingId = (r1.data as { id: string }).id;

    const [c1, c2, c3] = await Promise.all([
      confirmRiderSettlement({ settlementId: pendingId }),
      confirmRiderSettlement({ settlementId: pendingId }),
      confirmRiderSettlement({ settlementId: pendingId }),
    ]);
    expect(c1.success).toBe(true);
    expect(c2.success).toBe(true);
    expect(c3.success).toBe(true);
    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(60);
    expect((await riderRow(rider.id)).total_settled).toBe(60);
  });

  it('#221 captures cancelled-after-pickup and return-leg events once with stable instants', async () => {
    const rider = await newRider();
    const cancelOrderId = await newOrder(rider.id, {
      orderStatus: 'confirmed',
      riderEarning: 40,
      riderBasePay: 40,
      deliveredAt: undefined,
    });

    await supabaseAdmin
      .from('orders')
      .update({
        order_status: 'cancelled',
        cancellation_stage: 2,
        cancelled_by: 'customer',
      })
      .eq('id', cancelOrderId);

    let facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ source_kind: 'cancelled_after_pickup', amount: 40 });
    const cancelInstant = facts[0].earned_at;
    expect(cancelInstant).toBeTruthy();

    // A later refund update in a later week must not move or duplicate the earning.
    await supabaseAdmin
      .from('orders')
      .update({ refund_status: 'processed', updated_at: new Date().toISOString() })
      .eq('id', cancelOrderId);
    facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0].earned_at).toBe(cancelInstant);

    // Return-leg handback is a separate earning.
    const returnOrderId = await newOrder(rider.id, { riderEarning: 30 });
    const { data: returnRow, error } = await supabaseAdmin
      .from('order_returns')
      .insert({
        order_id: returnOrderId,
        rider_id: rider.id,
        status: 'returned',
        return_leg_earning: 25,
        penalty_amount: 0,
        confirmed_at: new Date().toISOString(),
      })
      .select('id')
      .single();
    if (error || !returnRow) throw new Error(error?.message ?? 'return insert failed');
    createdReturnIds.push(returnRow.id as string);

    facts = await factsFor(rider.id);
    expect(facts).toHaveLength(3);
    const returnFact = facts.find((f) => f.source_kind === 'return_leg');
    expect(returnFact).toBeTruthy();
    expect(returnFact?.source_id).toBe(returnRow.id);
    expect(Number(returnFact?.amount)).toBe(25);
    expect(Number(returnFact?.return_pay)).toBe(25);

    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(40 + 30 + 25);
  });

  it('#221 soft deletion and rate changes leave recorded earning facts intact', async () => {
    const rider = await newRider();
    const orderId = await newOrder(rider.id, {
      riderEarning: 35,
      riderBasePay: 30,
      riderPeakPay: 5,
    });

    await supabaseAdmin
      .from('orders')
      .update({ rider_earning: 999, deleted_at: new Date().toISOString() })
      .eq('id', orderId);
    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(Number(facts[0].amount)).toBe(35);

    // Financial fact columns are immutable in the database.
    const { error } = await supabaseAdmin
      .from('rider_earnings')
      .update({ amount: 1 })
      .eq('id', facts[0].id);
    expect(error).not.toBeNull();
    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(35);
  });

  it('#221 flags missing amounts or instants instead of inferring them', async () => {
    const rider = await newRider();
    await newOrder(rider.id, {
      riderEarning: null,
      riderBasePay: null,
      deliveredAt: undefined,
    });
    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0].amount).toBeNull();
    expect(facts[0].needs_review).toBe(true);
    expect(facts[0].earned_at).toBeNull();
    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(0);
    // Held facts are excluded from payable and cannot be reserved.
    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success).toBe(false);
  });

  it('#221 leaves unknown delivery components unknown in owner overview, snapshot and history', async () => {
    const rider = await newRider();
    await newOrder(rider.id, {
      riderEarning: 100,
      riderBasePay: null,
      riderReturnPay: null,
      riderPeakPay: null,
    });
    await signInAdmin();

    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      amount: 100,
      base_pay: null,
      return_pay: null,
      peak_pay: null,
      components_known: false,
      needs_review: false,
    });

    const overview = await getRiderSettlementOverview();
    expect(overview.success, overview.success ? '' : overview.error).toBe(true);
    if (!overview.success) return;
    const row = (overview.data as Array<Record<string, unknown>>).find(
      (r) => r.rider_id === rider.id,
    )!;
    expect(Number(row.period_deliveries)).toBe(1);
    expect(row.period_base_pay).toBeNull();
    expect(row.period_return_pay).toBeNull();
    expect(row.period_peak_pay).toBeNull();
    expect(Number(row.period_delivered_earnings)).toBe(100);
    expect(Number(row.outstanding_earnings)).toBe(100);
    expect(row.can_reserve).toBe(true);

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const snapshot = reserve.data as {
      id: string;
      items: Array<Record<string, unknown>>;
    };
    expect(snapshot.items[0]).toMatchObject({
      base_pay: null,
      return_pay: null,
      peak_pay: null,
      components_known: false,
    });
    const confirm = await confirmRiderSettlement({ settlementId: snapshot.id });
    expect(confirm.success, confirm.success ? '' : confirm.error).toBe(true);

    const history = await getSettlementHistory(rider.id);
    expect(history.success, history.success ? '' : history.error).toBe(true);
    if (!history.success) return;
    const entry = (history.data as Array<Record<string, unknown>>).find(
      (r) => r.id === snapshot.id,
    )!;
    expect(entry.delivered_base_pay).toBeNull();
    expect(entry.delivered_return_pay).toBeNull();
    expect(entry.delivered_peak_pay).toBeNull();
    expect(Number(entry.total_earnings)).toBe(100);
    expect(Number(entry.total_amount)).toBe(100);
  });

  it('#221 does not invent a delivery instant when an existing order is marked delivered without delivered_at', async () => {
    const rider = await newRider();
    const orderId = await newOrder(rider.id, {
      orderStatus: 'confirmed',
      riderEarning: 30,
      riderBasePay: 30,
      deliveredAt: null,
    });
    await supabaseAdmin.from('orders').update({ order_status: 'delivered' }).eq('id', orderId);

    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      source_kind: 'delivery',
      source_id: orderId,
      amount: 30,
      earned_at: null,
      needs_review: true,
      review_reason: 'missing earned instant',
    });
    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(0);
    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success).toBe(false);
  });

  it('#221 protects posted requests, payments, allocations and allocated earning facts from mutation or deletion', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 100, riderBasePay: 100 });
    await signInAdmin();
    const reserved = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserved.success, reserved.success ? '' : reserved.error).toBe(true);
    if (!reserved.success) return;
    const settlementId = (reserved.data as { id: string }).id;
    const confirmed = await confirmRiderSettlement({ settlementId });
    expect(confirmed.success, confirmed.success ? '' : confirmed.error).toBe(true);

    const fact = (await factsFor(rider.id))[0];
    const payment = (await paymentsFor(rider.id))[0];
    const { data: allocation } = await supabaseAdmin
      .from('rider_settlement_allocations')
      .select('id')
      .eq('settlement_id', settlementId)
      .eq('kind', 'earning')
      .single();

    const paymentUpdate = await supabaseAdmin
      .from('rider_payments')
      .update({ amount: 1 })
      .eq('id', payment.id);
    expect(paymentUpdate.error).not.toBeNull();

    const requestUpdate = await supabaseAdmin
      .from('rider_settlement_requests')
      .update({ cash_amount: 1 })
      .eq('id', settlementId);
    expect(requestUpdate.error).not.toBeNull();

    const allocationUpdate = await supabaseAdmin
      .from('rider_settlement_allocations')
      .update({ amount: 1 })
      .eq('id', allocation!.id);
    expect(allocationUpdate.error).not.toBeNull();

    const factUpdate = await supabaseAdmin
      .from('rider_earnings')
      .update({ review_reason: 'tampered' })
      .eq('id', fact.id);
    expect(factUpdate.error).not.toBeNull();
    const factDelete = await supabaseAdmin.from('rider_earnings').delete().eq('id', fact.id);
    expect(factDelete.error).not.toBeNull();

    const requestDelete = await supabaseAdmin
      .from('rider_settlement_requests')
      .delete()
      .eq('id', settlementId);
    expect(requestDelete.error).not.toBeNull();

    const { data: emptyConfirmed, error: emptyConfirmedError } = await supabaseAdmin
      .from('rider_settlement_requests')
      .insert({
        rider_id: rider.id,
        status: 'confirmed',
        earnings_total: 0,
        penalties_total: 0,
        debt_in: 0,
        debt_recovered: 0,
        debt_out: 0,
        cash_amount: 0,
        confirmed_at: '2026-01-11T06:00:00.000Z',
        confirmed_by: 'owner',
      })
      .select('id')
      .single();
    expect(emptyConfirmedError).toBeNull();
    const emptyConfirmedDelete = await supabaseAdmin
      .from('rider_settlement_requests')
      .delete()
      .eq('id', emptyConfirmed!.id);
    expect(emptyConfirmedDelete.error).not.toBeNull();

    const paymentDelete = await supabaseAdmin
      .from('rider_payments')
      .delete()
      .eq('id', payment.id);
    expect(paymentDelete.error).not.toBeNull();

    const allocationDelete = await supabaseAdmin
      .from('rider_settlement_allocations')
      .delete()
      .eq('id', allocation!.id);
    expect(allocationDelete.error).not.toBeNull();

    expect((await paymentsFor(rider.id)).map((row) => Number(row.amount))).toEqual([100]);
    expect(Number((await position(rider.id)).confirmed_paid_total)).toBe(100);
  });

  it('#221 blocks deleting a pending allocation outside cancellation and keeps confirmation consistent', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 100, riderBasePay: 100 });
    await signInAdmin();
    const reserved = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserved.success, reserved.success ? '' : reserved.error).toBe(true);
    if (!reserved.success) return;
    const settlementId = (reserved.data as { id: string }).id;
    const { data: allocation } = await supabaseAdmin
      .from('rider_settlement_allocations')
      .select('id')
      .eq('settlement_id', settlementId)
      .eq('kind', 'earning')
      .single();

    const allocationDelete = await supabaseAdmin
      .from('rider_settlement_allocations')
      .delete()
      .eq('id', allocation!.id);
    expect(allocationDelete.error).not.toBeNull();

    const confirmed = await confirmRiderSettlement({ settlementId });
    expect(confirmed.success, confirmed.success ? '' : confirmed.error).toBe(true);
    expect((await paymentsFor(rider.id)).map((row) => Number(row.amount))).toEqual([100]);
    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(0);
  });

  it('#222 applies penalties and recovers debt atomically without changing payments', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 1500, riderBasePay: 1500 });
    await signInAdmin();

    const first = await reserveRiderSettlement({ riderId: rider.id });
    expect(first.success).toBe(true);
    if (!first.success) return;
    const confirmed = await confirmRiderSettlement({
      settlementId: (first.data as { id: string }).id,
    });
    expect(confirmed.success).toBe(true);
    const payment = (await paymentsFor(rider.id))[0];
    const paidAt = payment.confirmed_at;

    await newPenaltyReturn(rider.id, 700);
    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(0);
    expect(Number(pos.unapplied_penalties)).toBe(700);
    expect(Number(pos.cash_payable)).toBe(0);

    // Zero-cash settlement posts the penalty as debt without a second payment.
    const reserveDebt = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserveDebt.success, reserveDebt.success ? '' : reserveDebt.error).toBe(true);
    if (!reserveDebt.success) return;
    expect(Number((reserveDebt.data as { cash_amount: number }).cash_amount)).toBe(0);
    const confirmDebt = await confirmRiderSettlement({
      settlementId: (reserveDebt.data as { id: string }).id,
    });
    expect(confirmDebt.success, confirmDebt.success ? '' : confirmDebt.error).toBe(true);

    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(1500);
    expect(payments[0].confirmed_at).toBe(paidAt);
    const row = await riderRow(rider.id);
    expect(Number(row.outstanding_penalty_debt)).toBe(700);

    // The zero-cash settlement is accounting history, not a cash payment; both views agree.
    const riderRead = await readRiderEarningsHistory(rider.id);
    expect(riderRead.success, riderRead.success ? '' : riderRead.error).toBe(true);
    if (riderRead.success) {
      expect(Number(riderRead.data.position?.confirmed_paid_total)).toBe(1500);
      expect(Number(riderRead.data.position?.confirmed_payments_count)).toBe(1);
      expect(Number(riderRead.data.position?.last_payment?.amount)).toBe(1500);
      expect(riderRead.data.paymentHistory).toHaveLength(1);
      expect(Number(riderRead.data.paymentHistory[0].amount)).toBe(1500);
      expect(riderRead.data.paymentHistory[0].id).toBe(payments[0].id);
      expect(riderRead.data.paymentHistoryTotal).toBe(1);
    }
    const overview = await getRiderSettlementOverview();
    expect(overview.success, overview.success ? '' : overview.error).toBe(true);
    if (overview.success) {
      const ownerRow = (overview.data as Array<{
        rider_id: string;
        last_payment_amount: number | null;
      }>).find((r) => r.rider_id === rider.id);
      expect(ownerRow).toBeDefined();
      expect(Number(ownerRow?.last_payment_amount)).toBe(1500);
    }

    const findingsRes = await supabaseAdmin.rpc('get_rider_settlement_reconciliation', {
      p_rider_ids: [rider.id],
    });
    expect(findingsRes.error).toBeNull();
    expect(findingsRes.data ?? []).toEqual([]);
  });

  it('#222 recovers prior debt and keeps later earnings payable', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 1000, riderBasePay: 1000 });
    // ₹200 prior debt established directly on the rider ledger.
    await supabaseAdmin.from('riders').update({ outstanding_penalty_debt: 200 }).eq('id', rider.id);

    const reserve1 = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve1.success, reserve1.success ? '' : reserve1.error).toBe(true);
    if (!reserve1.success) return;
    const snap = reserve1.data as {
      id: string;
      earnings_total: number;
      debt_in: number;
      debt_recovered: number;
      debt_out: number;
      cash_amount: number;
    };
    expect(Number(snap.debt_in)).toBe(200);
    expect(Number(snap.debt_recovered)).toBe(200);
    expect(Number(snap.debt_out)).toBe(0);
    expect(Number(snap.cash_amount)).toBe(800);

    const confirm1 = await confirmRiderSettlement({ settlementId: snap.id });
    expect(confirm1.success).toBe(true);
    expect((await riderRow(rider.id)).outstanding_penalty_debt).toBe(0);
    expect(Number((await paymentsFor(rider.id))[0].amount)).toBe(800);

    await newOrder(rider.id, { riderEarning: 500, riderBasePay: 500 });
    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(500);
    expect(Number(pos.cash_payable)).toBe(500);
  });

  it('#222 penalty arriving after reservation stays out of the reservation', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 500, riderBasePay: 500 });
    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as { id: string; cash_amount: number; penalties_total: number };
    expect(Number(pending.cash_amount)).toBe(500);

    await newPenaltyReturn(rider.id, 200);
    const posWhilePending = await position(rider.id);
    expect(Number(posWhilePending.unapplied_penalties)).toBe(200);

    const cancel = await cancelRiderSettlement({ settlementId: pending.id });
    expect(cancel.success).toBe(true);
    const rereserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(rereserve.success).toBe(true);
    if (rereserve.success) {
      const snap = rereserve.data as { penalties_total: number; cash_amount: number };
      expect(Number(snap.penalties_total)).toBe(200);
      expect(Number(snap.cash_amount)).toBe(300);
    }
  });

  it('#222 unapplied penalty reads exclude reserved penalties until the request is cancelled', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 500, riderBasePay: 500 });
    const penaltyReturnId = await newPenaltyReturn(rider.id, 150);

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as { id: string; penalties_total: number; cash_amount: number };
    expect(Number(pending.penalties_total)).toBe(150);
    expect(Number(pending.cash_amount)).toBe(350);

    const whilePending = await fetchUnappliedPenalties(rider.id);
    expect(whilePending.error).toBeNull();
    expect(whilePending.rows).toHaveLength(0);
    expect(Number((await position(rider.id)).unapplied_penalties)).toBe(0);

    const cancel = await cancelRiderSettlement({ settlementId: pending.id });
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);
    const afterCancel = await fetchUnappliedPenalties(rider.id);
    expect(afterCancel.error).toBeNull();
    expect(afterCancel.rows.map((row) => row.id)).toEqual([penaltyReturnId]);
    expect(Number(afterCancel.rows[0].penalty_amount)).toBe(150);
    expect(Number((await position(rider.id)).unapplied_penalties)).toBe(150);
  });

  it('#223 settles missed weeks together and preserves period coverage', async () => {
    const rider = await newRider();
    await newOrder(rider.id, {
      riderEarning: 2000,
      riderBasePay: 2000,
      deliveredAt: '2025-01-08T12:00:00+05:30',
    });
    await newOrder(rider.id, {
      riderEarning: 1500,
      riderBasePay: 1500,
      deliveredAt: '2025-01-15T12:00:00+05:30',
    });
    await signInAdmin();

    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(3500);
    expect(Number(pos.cash_payable)).toBe(3500);

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const snap = reserve.data as {
      id: string;
      cash_amount: number;
      periods: Array<{ week_start: string; week_end: string; amount: number }>;
    };
    expect(Number(snap.cash_amount)).toBe(3500);
    expect(snap.periods.map((p) => p.week_start).sort()).toEqual(['2025-01-06', '2025-01-13']);
    expect(snap.periods.reduce((sum, p) => sum + Number(p.amount), 0)).toBe(3500);

    const confirm = await confirmRiderSettlement({ settlementId: snap.id });
    expect(confirm.success).toBe(true);
    expect(Number((await paymentsFor(rider.id))[0].amount)).toBe(3500);
    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(0);

    // A later period cannot pay the same earnings again.
    await newOrder(rider.id, {
      riderEarning: 300,
      riderBasePay: 300,
      deliveredAt: '2025-01-22T12:00:00+05:30',
    });
    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(300);
  });

  it('#223 an unrelated in-progress delivery does not block finalized earnings', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 30, riderBasePay: 30 });
    await newOrder(rider.id, {
      orderStatus: 'preparing',
      riderEarning: 50,
      riderBasePay: 50,
      deliveredAt: undefined,
    });
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (reserve.success) {
      expect(Number((reserve.data as { earnings_total: number }).earnings_total)).toBe(30);
    }
  });

  it('#221 earnings added after reservation stay outstanding and owner/rider views agree', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 100, riderBasePay: 100 });
    await signInAdmin();

    const reserve1 = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve1.success, reserve1.success ? '' : reserve1.error).toBe(true);
    if (!reserve1.success) return;
    const pending = reserve1.data as { id: string; cash_amount: number; earnings_total: number };
    expect(Number(pending.cash_amount)).toBe(100);

    await newOrder(rider.id, { riderEarning: 80, riderBasePay: 80 });
    const pendingSnap = await supabaseAdmin.rpc('get_rider_settlement_request_snapshot', {
      p_settlement_id: pending.id,
    });
    expect(pendingSnap.error).toBeNull();
    const snap = pendingSnap.data as { earnings_total: number; cash_amount: number; items: unknown[] };
    expect(Number(snap.earnings_total)).toBe(100);
    expect(Number(snap.cash_amount)).toBe(100);
    expect(snap.items).toHaveLength(1);
    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(80);

    const confirm1 = await confirmRiderSettlement({ settlementId: pending.id });
    expect(confirm1.success, confirm1.success ? '' : confirm1.error).toBe(true);
    expect((await paymentsFor(rider.id)).map((p) => Number(p.amount))).toEqual([100]);

    const after = await position(rider.id);
    expect(Number(after.outstanding_earnings)).toBe(80);
    expect(Number(after.cash_payable)).toBe(80);

    const token = await mintRiderToken(rider);
    const [riderRead, overview] = await Promise.all([
      getRiderEarningHistory(rider.id, token),
      getRiderSettlementOverview(),
    ]);
    expect(riderRead.success, riderRead.success ? '' : riderRead.error).toBe(true);
    expect(overview.success, overview.success ? '' : overview.error).toBe(true);
    if (!riderRead.success || !overview.success) return;
    const summary = riderRead.data;
    const ownerRow = (overview.data as unknown as Array<Record<string, unknown>>).find(
      (row) => row.rider_id === rider.id,
    )!;
    expect(summary.position).not.toBeNull();
    expect(Number(summary.position?.outstanding_earnings)).toBe(80);
    expect(Number(summary.position?.cash_payable)).toBe(80);
    expect(Number(summary.position?.confirmed_paid_total)).toBe(100);
    expect(Number(summary.position?.confirmed_payments_count)).toBe(1);
    expect(summary.paymentHistory).toHaveLength(1);
    expect(Number(summary.paymentHistory[0].amount)).toBe(100);
    expect(Number(ownerRow.outstanding_earnings)).toBe(80);
    expect(Number(ownerRow.cash_payable)).toBe(80);
    expect(Number(ownerRow.period_confirmed_cash)).toBe(100);
    expect(ownerRow.pending_settlement_id).toBeNull();
    expect(Number(ownerRow.held_earnings)).toBe(Number(summary.position?.held_earnings));
    expect(Number(ownerRow.unapplied_penalties)).toBe(Number(summary.position?.unapplied_penalties));
    expect(Number(ownerRow.debt_outstanding)).toBe(Number(summary.position?.debt_outstanding));
    const riderWeekTotal = summary.weekDays.reduce(
      (sum, day) => sum + day.deliveredEarnings + day.cancelledEarnings + day.otherEarnings,
      0,
    );
    expect(riderWeekTotal).toBe(180);
    expect(Number(ownerRow.period_earnings)).toBe(riderWeekTotal);
    const facts = await factsFor(rider.id);
    expect(facts.map((f) => Number(f.base_pay)).sort((a, b) => a - b)).toEqual([80, 100]);
  });

  it('#222 pays only the cash due after a new deduction and applies it once under concurrent confirmations', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 1000, riderBasePay: 1000 });
    await signInAdmin();

    const first = await reserveRiderSettlement({ riderId: rider.id });
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    const firstConfirm = await confirmRiderSettlement({
      settlementId: (first.data as { id: string }).id,
    });
    expect(firstConfirm.success, firstConfirm.success ? '' : firstConfirm.error).toBe(true);
    const originalPayment = (await paymentsFor(rider.id))[0];
    expect(Number(originalPayment.amount)).toBe(1000);

    await newOrder(rider.id, { riderEarning: 500, riderBasePay: 500 });
    const penaltyReturnId = await newPenaltyReturn(rider.id, 200);
    const pre = await position(rider.id);
    expect(Number(pre.outstanding_earnings)).toBe(500);
    expect(Number(pre.unapplied_penalties)).toBe(200);
    expect(Number(pre.cash_payable)).toBe(300);

    const second = await reserveRiderSettlement({ riderId: rider.id });
    expect(second.success, second.success ? '' : second.error).toBe(true);
    if (!second.success) return;
    const pending = second.data as {
      id: string;
      earnings_total: number;
      penalties_total: number;
      debt_in: number;
      cash_amount: number;
    };
    expect(Number(pending.earnings_total)).toBe(500);
    expect(Number(pending.penalties_total)).toBe(200);
    expect(Number(pending.debt_in)).toBe(0);
    expect(Number(pending.cash_amount)).toBe(300);

    const confirms = await Promise.all([
      confirmRiderSettlement({ settlementId: pending.id }),
      confirmRiderSettlement({ settlementId: pending.id }),
      confirmRiderSettlement({ settlementId: pending.id }),
    ]);
    for (const res of confirms) expect(res.success, res.success ? '' : res.error).toBe(true);

    const payments = (await paymentsFor(rider.id)).sort((a, b) => Number(a.amount) - Number(b.amount));
    expect(payments.map((p) => Number(p.amount))).toEqual([300, 1000]);
    const preserved = payments.find((p) => p.id === originalPayment.id);
    expect(preserved?.confirmed_at).toBe(originalPayment.confirmed_at);

    const { data: penaltyRow, error: penaltyError } = await supabaseAdmin
      .from('order_returns')
      .select('penalty_applied_at, penalty_applied_settlement_id, penalty_reserved_settlement_id')
      .eq('id', penaltyReturnId)
      .single();
    expect(penaltyError).toBeNull();
    expect(penaltyRow?.penalty_applied_settlement_id).toBe(pending.id);
    expect(penaltyRow?.penalty_applied_at).toBeTruthy();
    expect(penaltyRow?.penalty_reserved_settlement_id).toBeNull();

    const { data: allocs } = await supabaseAdmin
      .from('rider_settlement_allocations')
      .select('kind, amount, penalty_return_id')
      .eq('settlement_id', pending.id);
    const penalties = (allocs ?? []).filter((a) => a.kind === 'penalty');
    expect(penalties).toHaveLength(1);
    expect(Number(penalties[0].amount)).toBe(200);
    expect(penalties[0].penalty_return_id).toBe(penaltyReturnId);
    expect((allocs ?? []).some((a) => a.kind === 'debt_recovery')).toBe(false);

    const row = await riderRow(rider.id);
    expect(Number(row.outstanding_penalty_debt)).toBe(0);
    expect(Number(row.total_settled)).toBe(1300);
    const finalPos = await position(rider.id);
    expect(Number(finalPos.outstanding_earnings)).toBe(0);
    expect(Number(finalPos.unapplied_penalties)).toBe(0);
    expect(Number(finalPos.confirmed_paid_total)).toBe(1300);
    expect(Number(finalPos.confirmed_payments_count)).toBe(2);
  });

  it('#222 concurrent confirmations recover prior debt exactly once', async () => {
    const rider = await newRider();
    await newOrder(rider.id, { riderEarning: 1000, riderBasePay: 1000 });
    await supabaseAdmin.from('riders').update({ outstanding_penalty_debt: 300 }).eq('id', rider.id);
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as {
      id: string;
      debt_in: number;
      debt_recovered: number;
      debt_out: number;
      cash_amount: number;
    };
    expect(Number(pending.debt_in)).toBe(300);
    expect(Number(pending.debt_recovered)).toBe(300);
    expect(Number(pending.debt_out)).toBe(0);
    expect(Number(pending.cash_amount)).toBe(700);

    const confirms = await Promise.all([
      confirmRiderSettlement({ settlementId: pending.id }),
      confirmRiderSettlement({ settlementId: pending.id }),
      confirmRiderSettlement({ settlementId: pending.id }),
    ]);
    for (const res of confirms) expect(res.success, res.success ? '' : res.error).toBe(true);

    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(700);
    const row = await riderRow(rider.id);
    expect(Number(row.outstanding_penalty_debt)).toBe(0);
    expect(Number(row.total_settled)).toBe(700);
    const { data: allocs } = await supabaseAdmin
      .from('rider_settlement_allocations')
      .select('kind, amount')
      .eq('settlement_id', pending.id);
    const debtAllocs = (allocs ?? []).filter((a) => a.kind === 'debt_recovery');
    expect(debtAllocs).toHaveLength(1);
    expect(Number(debtAllocs[0].amount)).toBe(300);
    expect(Number((await position(rider.id)).confirmed_paid_total)).toBe(700);
  });

  it('#223 uses IST week boundaries, counts a Sunday final fraction once, and rolls over month and year', async () => {
    const rider = await newRider();
    const fixtures = [
      { at: '2024-12-29T23:59:59.999+05:30', amount: 10 },
      { at: '2024-12-30T00:00:00.000+05:30', amount: 20 },
      { at: '2024-12-31T23:59:59.999+05:30', amount: 30 },
      { at: '2025-01-01T00:00:00.000+05:30', amount: 40 },
      { at: '2025-01-05T23:59:59.999+05:30', amount: 50 },
      { at: '2025-01-06T00:00:00.000+05:30', amount: 60 },
    ];
    const { error: insertError } = await supabaseAdmin.from('rider_earnings').insert(
      fixtures.map((fixture) => ({
        rider_id: rider.id,
        source_kind: 'delivery',
        source_id: crypto.randomUUID(),
        earned_at: new Date(fixture.at).toISOString(),
        amount: fixture.amount,
        base_pay: fixture.amount,
        components_known: true,
      })),
    );
    expect(insertError).toBeNull();
    await signInAdmin();

    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(210);

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const snap = reserve.data as {
      cash_amount: number;
      periods: Array<{ week_start: string; week_end: string; amount: number }>;
    };
    expect(Number(snap.cash_amount)).toBe(210);
    expect(
      snap.periods.map((period) => ({
        start: period.week_start,
        end: period.week_end,
        amount: Number(period.amount),
      })),
    ).toEqual([
      { start: '2024-12-23', end: '2024-12-29', amount: 10 },
      { start: '2024-12-30', end: '2025-01-05', amount: 140 },
      { start: '2025-01-06', end: '2025-01-12', amount: 60 },
    ]);

    const { data: activity, error: activityError } = await supabaseAdmin.rpc(
      'get_rider_earning_activity_summary',
      { p_rider_id: rider.id, p_start: '2024-12-30', p_end: '2025-01-05' },
    );
    expect(activityError).toBeNull();
    const days = (activity as { days: Array<{ date: string; deliveredEarnings: number }> }).days;
    const byDate = new Map(days.map((day) => [day.date, Number(day.deliveredEarnings)]));
    expect(byDate.get('2024-12-30')).toBe(20);
    expect(byDate.get('2024-12-31')).toBe(30);
    expect(byDate.get('2025-01-01')).toBe(40);
    expect(byDate.get('2025-01-05')).toBe(50);
    expect(byDate.has('2025-01-06')).toBe(false);
    expect(days.reduce((sum, day) => sum + Number(day.deliveredEarnings), 0)).toBe(140);
  });

  it('#223 confirming a late older earning neither reapplies a penalty nor replays debt by week', async () => {
    const rider = await newRider();
    const { error: insertError } = await supabaseAdmin.from('rider_earnings').insert([
      {
        rider_id: rider.id,
        source_kind: 'delivery',
        source_id: crypto.randomUUID(),
        earned_at: new Date('2025-01-01T12:00:00+05:30').toISOString(),
        amount: 1000,
        base_pay: 1000,
        components_known: true,
      },
      {
        rider_id: rider.id,
        source_kind: 'delivery',
        source_id: crypto.randomUUID(),
        earned_at: new Date('2025-01-08T12:00:00+05:30').toISOString(),
        amount: 500,
        base_pay: 500,
        components_known: true,
      },
    ]);
    expect(insertError).toBeNull();
    const penaltyReturnId = await newPenaltyReturn(rider.id, 200);
    await signInAdmin();

    const first = await reserveRiderSettlement({ riderId: rider.id });
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    const firstPending = first.data as { id: string; cash_amount: number; penalties_total: number };
    expect(Number(firstPending.cash_amount)).toBe(1300);
    expect(Number(firstPending.penalties_total)).toBe(200);
    const firstConfirm = await confirmRiderSettlement({ settlementId: firstPending.id });
    expect(firstConfirm.success, firstConfirm.success ? '' : firstConfirm.error).toBe(true);

    // A late-recorded earning from the already-settled earlier week arrives later.
    const { error: lateError } = await supabaseAdmin.from('rider_earnings').insert({
      rider_id: rider.id,
      source_kind: 'delivery',
      source_id: crypto.randomUUID(),
      earned_at: new Date('2025-01-02T12:00:00+05:30').toISOString(),
      amount: 300,
      base_pay: 300,
      components_known: true,
    });
    expect(lateError).toBeNull();

    const afterLate = await position(rider.id);
    expect(Number(afterLate.outstanding_earnings)).toBe(300);
    expect(Number(afterLate.unapplied_penalties)).toBe(0);
    expect(Number(afterLate.debt_outstanding)).toBe(0);
    expect(Number(afterLate.cash_payable)).toBe(300);

    const second = await reserveRiderSettlement({ riderId: rider.id });
    expect(second.success, second.success ? '' : second.error).toBe(true);
    if (!second.success) return;
    const secondPending = second.data as {
      id: string;
      penalties_total: number;
      debt_in: number;
      cash_amount: number;
      periods: Array<{ week_start: string; week_end: string; amount: number }>;
    };
    expect(Number(secondPending.penalties_total)).toBe(0);
    expect(Number(secondPending.debt_in)).toBe(0);
    expect(Number(secondPending.cash_amount)).toBe(300);
    expect(
      secondPending.periods.map((period) => ({
        start: period.week_start,
        end: period.week_end,
        amount: Number(period.amount),
      })),
    ).toEqual([{ start: '2024-12-30', end: '2025-01-05', amount: 300 }]);
    const secondConfirm = await confirmRiderSettlement({ settlementId: secondPending.id });
    expect(secondConfirm.success, secondConfirm.success ? '' : secondConfirm.error).toBe(true);

    const { data: penaltyRow } = await supabaseAdmin
      .from('order_returns')
      .select('penalty_applied_settlement_id')
      .eq('id', penaltyReturnId)
      .single();
    expect(penaltyRow?.penalty_applied_settlement_id).toBe(firstPending.id);
    const { data: penaltyAllocs } = await supabaseAdmin
      .from('rider_settlement_allocations')
      .select('settlement_id, kind, amount')
      .eq('penalty_return_id', penaltyReturnId);
    expect(penaltyAllocs).toHaveLength(1);
    expect(penaltyAllocs?.[0].settlement_id).toBe(firstPending.id);
    expect(Number(penaltyAllocs?.[0].amount)).toBe(200);

    const payments = await paymentsFor(rider.id);
    expect(payments.map((p) => Number(p.amount)).sort((a, b) => a - b)).toEqual([300, 1300]);
    const row = await riderRow(rider.id);
    expect(Number(row.outstanding_penalty_debt)).toBe(0);
    expect(Number(row.total_settled)).toBe(1600);
    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(0);
  });

  it('#223 paginates ledger history while totals include every eligible row', async () => {
    const rider = await newRider();
    // 1005 facts exceed the default 1000-row API page.
    const rows = Array.from({ length: 1005 }, (_, i) => ({
      rider_id: rider.id,
      source_kind: 'delivery',
      source_id: crypto.randomUUID(),
      earned_at: new Date(Date.UTC(2025, 0, 1, i)).toISOString(),
      amount: 1,
      base_pay: 1,
      components_known: true,
    }));
    for (let i = 0; i < rows.length; i += 250) {
      const { error } = await supabaseAdmin.from('rider_earnings').insert(rows.slice(i, i + 250));
      if (error) throw new Error(error.message);
    }

    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(1005);

    const { data: page1, error: e1 } = await supabaseAdmin.rpc('get_rider_ledger_entries', {
      p_rider_id: rider.id,
      p_limit: 50,
      p_offset: 0,
    });
    const { data: page2, error: e2 } = await supabaseAdmin.rpc('get_rider_ledger_entries', {
      p_rider_id: rider.id,
      p_limit: 50,
      p_offset: 50,
    });
    expect(e1).toBeNull();
    expect(e2).toBeNull();
    const p1 = page1 as unknown as { total: number; entries: Array<{ id: string }> };
    const p2 = page2 as unknown as { total: number; entries: Array<{ id: string }> };
    expect(p1.total).toBe(1005);
    expect(p1.entries).toHaveLength(50);
    expect(p2.entries).toHaveLength(50);
    expect(p1.entries[0].id).not.toBe(p2.entries[0].id);

    const otherRider = await newRider();
    const otherRows = [5, 10, 15].map((amount) => ({
      rider_id: otherRider.id,
      source_kind: 'delivery',
      source_id: crypto.randomUUID(),
      earned_at: new Date('2025-01-02T12:00:00+05:30').toISOString(),
      amount,
      base_pay: amount,
      components_known: true,
    }));
    const { error: otherInsertError } = await supabaseAdmin.from('rider_earnings').insert(otherRows);
    expect(otherInsertError).toBeNull();

    expect(Number((await position(rider.id)).outstanding_earnings)).toBe(1005);
    expect(Number((await position(otherRider.id)).outstanding_earnings)).toBe(30);
    const { data: otherPage, error: otherPageError } = await supabaseAdmin.rpc('get_rider_ledger_entries', {
      p_rider_id: otherRider.id,
      p_limit: 50,
      p_offset: 0,
    });
    expect(otherPageError).toBeNull();
    const otherResult = otherPage as unknown as { total: number; entries: Array<{ id: string }> };
    expect(otherResult.total).toBe(3);
    expect(otherResult.entries).toHaveLength(3);

    const { data: positions, error: positionsError } = await supabaseAdmin.rpc(
      'list_rider_settlement_positions',
      {
        p_period_start: new Date('2025-01-01T00:00:00+05:30').toISOString(),
        p_period_end: new Date('2025-01-02T00:00:00+05:30').toISOString(),
      },
    );
    expect(positionsError).toBeNull();
    const positionRows = positions as unknown as Array<{ rider_id: string; outstanding_earnings: number }>;
    expect(Number(positionRows.find((row) => row.rider_id === rider.id)?.outstanding_earnings)).toBe(1005);
    expect(Number(positionRows.find((row) => row.rider_id === otherRider.id)?.outstanding_earnings)).toBe(30);

    const { data: activity, error: activityError } = await supabaseAdmin.rpc(
      'get_rider_earning_activity_summary',
      { p_rider_id: rider.id, p_start: '2025-01-01', p_end: '2025-03-31' },
    );
    expect(activityError).toBeNull();
    const activityDays = (activity as { days: Array<{ deliveredEarnings: number }> }).days;
    expect(activityDays.reduce((sum, day) => sum + Number(day.deliveredEarnings), 0)).toBe(1005);
  });

  it('#223 owner settlement history reads past the API page cap without dropping rows', async () => {
    const rider = await newRider();
    const legacyRows = Array.from({ length: 201 }, (_, index) => {
      const weekStart = new Date(Date.UTC(2020, 0, 6) + index * 7 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const weekEnd = new Date(Date.parse(`${weekStart}T00:00:00Z`) + 6 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      return {
        rider_id: rider.id,
        week_start: weekStart,
        week_end: weekEnd,
        total_deliveries: 1,
        total_earnings: 10,
        total_bonus: 0,
        total_amount: 10,
        delivered_base_pay: 10,
        delivered_return_pay: 0,
        delivered_peak_pay: 0,
        notes: `${TAG} legacy page ${index}`,
        settled_at: new Date(Date.UTC(2020, 0, 12) + index * 7 * 86_400_000).toISOString(),
      };
    });
    for (let index = 0; index < legacyRows.length; index += 100) {
      const { error } = await supabaseAdmin
        .from('rider_settlements')
        .insert(legacyRows.slice(index, index + 100));
      if (error) throw new Error(error.message);
    }

    const earningRows = Array.from({ length: 201 }, () => ({
      rider_id: rider.id,
      source_kind: 'delivery',
      source_id: crypto.randomUUID(),
      earned_at: '2026-01-05T06:00:00.000Z',
      amount: 1,
      base_pay: 1,
      return_pay: 0,
      peak_pay: 0,
      components_known: true,
    }));
    const { data: insertedEarnings, error: earningsError } = await supabaseAdmin
      .from('rider_earnings')
      .insert(earningRows)
      .select('id');
    if (earningsError || !insertedEarnings) throw new Error(earningsError?.message ?? 'no earnings');
    const earningIds = insertedEarnings.map((row) => row.id as string);

    const { data: request, error: requestError } = await supabaseAdmin
      .from('rider_settlement_requests')
      .insert({
        rider_id: rider.id,
        status: 'confirmed',
        earnings_total: 201,
        penalties_total: 0,
        debt_in: 0,
        debt_recovered: 0,
        debt_out: 0,
        cash_amount: 201,
        confirmed_at: '2026-01-11T06:00:00.000Z',
        confirmed_by: 'owner',
        notes: `${TAG} allocated request`,
      })
      .select('id')
      .single();
    if (requestError || !request) throw new Error(requestError?.message ?? 'no request');

    const { error: allocationsError } = await supabaseAdmin
      .from('rider_settlement_allocations')
      .insert(
        earningIds.map((earningId) => ({
          settlement_id: request.id,
          kind: 'earning',
          earning_id: earningId,
          amount: 1,
        })),
      );
    if (allocationsError) throw new Error(allocationsError.message);

    const extraRequests = Array.from({ length: 200 }, (_, index) => ({
      rider_id: rider.id,
      status: 'confirmed',
      earnings_total: 0,
      penalties_total: 0,
      debt_in: 0,
      debt_recovered: 0,
      debt_out: 0,
      cash_amount: 0,
      confirmed_at: new Date(Date.parse('2026-01-12T06:00:00.000Z') + index * 1000).toISOString(),
      confirmed_by: 'owner',
      notes: `${TAG} request page ${index}`,
    }));
    const { error: extraRequestsError } = await supabaseAdmin
      .from('rider_settlement_requests')
      .insert(extraRequests);
    if (extraRequestsError) throw new Error(extraRequestsError.message);

    await signInAdmin();
    const history = await getSettlementHistory(rider.id);
    expect(history.success, history.success ? '' : history.error).toBe(true);
    if (!history.success) return;
    const entries = history.data as Array<{
      id: string;
      total_deliveries: number;
      delivered_base_pay: number | null;
      total_earnings: number;
    }>;
    expect(entries).toHaveLength(402);
    const allocatedEntry = entries.find((entry) => entry.id === request.id);
    expect(allocatedEntry).toBeDefined();
    expect(allocatedEntry?.total_deliveries).toBe(201);
    expect(Number(allocatedEntry?.delivered_base_pay)).toBe(201);
    expect(Number(allocatedEntry?.total_earnings)).toBe(201);
  });
});
