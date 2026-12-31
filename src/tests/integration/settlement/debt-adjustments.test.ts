import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  confirmRiderSettlement,
  cancelRiderSettlement,
  getRiderSettlementOverview,
  reserveRiderSettlement,
} from '@/app/actions/settlementActions';
import {
  getRiderDebtHistory,
  recordDebtCorrection,
  recordDebtRepayment,
  recordDebtWaiver,
} from '@/app/actions/debtAdjustmentActions';
import { getRiderEarningHistory } from '@/app/actions/riderActions.server';
import { resolveRiderProfileLock } from '@/lib/cancellation';
import { PENDING_SETTLEMENT_ADJUSTMENT_ERROR } from '@/lib/debtAdjustments';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  seedOrder,
  supabaseAdmin,
  supabaseAnon,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-DEBT-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const createdReturnIds: string[] = [];
const phones: string[] = [];
let requestSeq = 0;

function requestId(): string {
  requestSeq += 1;
  return `${TAG}-REQ-${requestSeq}`;
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newRider(isOnline = true) {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function setDebt(riderId: string, debt: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('riders')
    .update({ outstanding_penalty_debt: debt })
    .eq('id', riderId);
  if (error) throw new Error(`setDebt failed: ${error.message}`);
}

async function newEarning(riderId: string, amount: number, overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('87');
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
    riderEarning: amount,
    riderBasePay: amount,
    riderReturnPay: 0,
    riderPeakPay: 0,
    distanceKm: 3,
    deliveredAt: new Date().toISOString(),
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function newReturn(riderId: string, options: { status?: string; createdAt?: string } = {}) {
  const orderId = await newEarning(riderId, 0, {
    orderStatus: 'cancelled',
    cancellationStage: 3,
    riderEarning: 0,
    riderBasePay: 0,
    deliveredAt: undefined,
  });
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .insert({
      order_id: orderId,
      rider_id: riderId,
      status: options.status ?? 'pending',
      return_leg_earning: 0,
      penalty_amount: 0,
      created_at: options.createdAt ?? new Date().toISOString(),
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`return insert failed: ${error?.message ?? 'no row'}`);
  createdReturnIds.push(data.id as string);
  return data.id as string;
}

async function riderRow(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('is_active, is_online, outstanding_penalty_debt, total_settled')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`rider read failed: ${error?.message ?? 'no row'}`);
  return data as {
    is_active: boolean;
    is_online: boolean;
    outstanding_penalty_debt: number;
    total_settled: number;
  };
}

async function debtRows(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_debt_movements')
    .select('*')
    .eq('rider_id', riderId)
    .order('recorded_at', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });
  if (error) throw new Error(`movement read failed: ${error.message}`);
  return data ?? [];
}

async function history(riderId: string) {
  const res = await getRiderDebtHistory({ riderId });
  if (!res.success) throw new Error(`history failed: ${res.error}`);
  return res.data!;
}

function expectMoney(value: unknown, expected: number) {
  expect(Number(value)).toBeCloseTo(expected, 2);
}

describe('spec #225 workstream C debt adjustments (#243)', () => {
  beforeAll(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    await signInAdmin();
    for (const id of createdReturnIds.splice(0)) {
      await supabaseAdmin.from('order_returns').delete().eq('id', id);
    }
    for (const id of createdOrderIds.splice(0)) await deleteOrder(id);
    for (const phone of phones.splice(0)) await deleteCustomerByPhones([phone]);
    for (const riderId of createdRiderIds.splice(0)) await deleteRider(riderId);
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    for (const riderId of createdRiderIds) await deleteRider(riderId);
  });

  it('₹928 debt, ₹600 absorbed by confirmed settlement, ₹100 repayment, ₹228 waiver reach ₹0 with distinct history and no double deduction', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 928);
    await newEarning(rider.id, 600);
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as { id: string; debt_in: number; debt_recovered: number; debt_reserved: number };
    expectMoney(pending.debt_in, 928);
    expectMoney(pending.debt_recovered, 600);
    expectMoney(pending.debt_reserved, 600);

    const confirm = await confirmRiderSettlement({ settlementId: pending.id });
    expect(confirm.success, confirm.success ? '' : confirm.error).toBe(true);
    if (!confirm.success) return;
    expectMoney((confirm.data as { debt_out: number }).debt_out, 328);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 328);

    const repay = await recordDebtRepayment({
      riderId: rider.id,
      amount: 100,
      note: 'Cash received',
      requestId: requestId(),
    });
    expect(repay.success, repay.success ? '' : repay.error).toBe(true);
    if (!repay.success) return;
    expectMoney(repay.data.balance_after, 228);
    expect(repay.data.recorded_by_role).toBe('owner');
    expect(repay.data.recorded_at).toBeTruthy();
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 228);

    const waive = await recordDebtWaiver({
      riderId: rider.id,
      amount: 228,
      reason: 'Owner goodwill waiver',
      requestId: requestId(),
    });
    expect(waive.success, waive.success ? '' : waive.error).toBe(true);
    if (!waive.success) return;
    expectMoney(waive.data.balance_after, 0);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 0);

    const debtHistory = await history(rider.id);
    expectMoney(debtHistory.debt_outstanding, 0);
    expectMoney(debtHistory.debt_reserved, 0);
    expectMoney(debtHistory.debt_adjustable, 0);
    expect(debtHistory.movements).toHaveLength(3);
    // Newest first.
    expect(debtHistory.movements.map((m) => m.movement_type)).toEqual([
      'waiver',
      'repayment',
      'settlement_earnings_deduction',
    ]);
    expect(debtHistory.movements.map((m) => Number(m.running_balance))).toEqual([0, 228, 328]);
    expect(debtHistory.movements.map((m) => m.reason)).toEqual([
      'Owner goodwill waiver',
      'Cash received',
      'Settlement earnings deduction',
    ]);
    expect(debtHistory.movements[2].settlement_id).toBe(pending.id);
    expect(debtHistory.movements[2].recorded_by_role).toBe('owner');

    // Owner overview and rider earnings read show the same figures.
    const overview = await getRiderSettlementOverview();
    expect(overview.success, overview.success ? '' : overview.error).toBe(true);
    if (!overview.success) return;
    const ownerRow = (overview.data as Array<Record<string, unknown>>).find((r) => r.rider_id === rider.id)!;
    expectMoney(ownerRow.debt_outstanding, 0);
    expectMoney(ownerRow.debt_reserved, 0);
    expectMoney(ownerRow.debt_adjustable, 0);

    const token = await mintRiderToken(rider);
    const riderRead = await getRiderEarningHistory(rider.id, token);
    expect(riderRead.success, riderRead.success ? '' : riderRead.error).toBe(true);
    if (!riderRead.success) return;
    expectMoney(riderRead.data.outstandingPenaltyDebt, 0);
    expectMoney(riderRead.data.debtHistory.balance, 0);
    expect(riderRead.data.debtHistory.movements.map((m) => m.movement_type)).toEqual([
      'waiver',
      'repayment',
      'settlement_earnings_deduction',
    ]);
    expect(riderRead.data.debtHistory.movements.map((m) => Number(m.running_balance))).toEqual([0, 228, 328]);

    // Later earnings are not deducted again for the cleared debt.
    await newEarning(rider.id, 50);
    const secondReserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(secondReserve.success, secondReserve.success ? '' : secondReserve.error).toBe(true);
    if (!secondReserve.success) return;
    const second = secondReserve.data as { id: string; debt_recovered: number; cash_amount: number };
    expectMoney(second.debt_recovered, 0);
    expectMoney(second.cash_amount, 50);
    const secondConfirm = await confirmRiderSettlement({ settlementId: second.id });
    expect(secondConfirm.success, secondConfirm.success ? '' : secondConfirm.error).toBe(true);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 0);
    expect(await debtRows(rider.id)).toHaveLength(3);
  });

  it('refuses invalid, zero, negative, over-balance and reasonless waiver adjustments with two-decimal arithmetic', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 20.5);
    await signInAdmin();

    const before = await debtRows(rider.id);

    const over = await recordDebtRepayment({ riderId: rider.id, amount: 20.51, requestId: requestId() });
    expect(over.success).toBe(false);
    if (!over.success) expect(over.error).toMatch(/exceeds outstanding debt/i);

    const zero = await recordDebtRepayment({ riderId: rider.id, amount: 0, requestId: requestId() });
    expect(zero.success).toBe(false);

    const negative = await recordDebtRepayment({ riderId: rider.id, amount: -5, requestId: requestId() });
    expect(negative.success).toBe(false);

    const invalid = await recordDebtRepayment({ riderId: rider.id, amount: 'abc', requestId: requestId() });
    expect(invalid.success).toBe(false);

    const precision = await recordDebtRepayment({ riderId: rider.id, amount: 1.005, requestId: requestId() });
    expect(precision.success).toBe(false);
    if (!precision.success) expect(precision.error).toMatch(/two decimal/i);

    const noReason = await recordDebtWaiver({ riderId: rider.id, amount: 5, reason: '   ', requestId: requestId() });
    expect(noReason.success).toBe(false);
    if (!noReason.success) expect(noReason.error).toMatch(/reason/i);

    const overWaiver = await recordDebtWaiver({ riderId: rider.id, amount: 20.51, reason: 'Too much', requestId: requestId() });
    expect(overWaiver.success).toBe(false);

    expect(await debtRows(rider.id)).toHaveLength(before.length);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 20.5);

    const exact = await recordDebtRepayment({ riderId: rider.id, amount: 10.25, requestId: requestId() });
    expect(exact.success, exact.success ? '' : exact.error).toBe(true);
    if (exact.success) expectMoney(exact.data.balance_after, 10.25);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 10.25);

    const last = await recordDebtWaiver({ riderId: rider.id, amount: 10.25, reason: 'Final waiver', requestId: requestId() });
    expect(last.success, last.success ? '' : last.error).toBe(true);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 0);

    const belowZero = await recordDebtRepayment({ riderId: rider.id, amount: 0.01, requestId: requestId() });
    expect(belowZero.success).toBe(false);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 0);
  });

  it('reserves pending settlement debt: refuses beyond adjustable, allows remainder, confirms recovery, and cancel releases reservation', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 928);
    await newEarning(rider.id, 600);
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as { id: string; debt_reserved: number };

    const overview = await getRiderSettlementOverview();
    expect(overview.success).toBe(true);
    if (overview.success) {
      const row = (overview.data as Array<Record<string, unknown>>).find((r) => r.rider_id === rider.id)!;
      expectMoney(row.debt_outstanding, 928);
      expectMoney(row.debt_reserved, 600);
      expectMoney(row.debt_adjustable, 328);
    }

    const refused = await recordDebtRepayment({ riderId: rider.id, amount: 400, requestId: requestId() });
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error).toBe(PENDING_SETTLEMENT_ADJUSTMENT_ERROR);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 928);
    expect(await debtRows(rider.id)).toHaveLength(0);

    const allowed = await recordDebtRepayment({ riderId: rider.id, amount: 328, requestId: requestId() });
    expect(allowed.success, allowed.success ? '' : allowed.error).toBe(true);
    if (!allowed.success) return;
    expectMoney(allowed.data.balance_after, 600);
    expectMoney(allowed.data.debt_reserved, 600);
    expectMoney(allowed.data.debt_adjustable, 0);

    // Pending settlement snapshot and amount/coverage are unchanged by adjustment.
    const { data: pendingAfterAdjust } = await supabaseAdmin
      .from('rider_settlement_requests')
      .select('earnings_total, debt_in, debt_recovered, debt_reserved, cash_amount, status')
      .eq('id', pending.id)
      .single();
    expect(pendingAfterAdjust).toMatchObject({ status: 'pending' });
    expectMoney(pendingAfterAdjust?.debt_recovered, 600);
    expectMoney(pendingAfterAdjust?.debt_reserved, 600);
    expectMoney(pendingAfterAdjust?.cash_amount, 0);

    const blockedWaiver = await recordDebtWaiver({
      riderId: rider.id,
      amount: 0.01,
      reason: 'Should be reserved',
      requestId: requestId(),
    });
    expect(blockedWaiver.success).toBe(false);
    if (!blockedWaiver.success) expect(blockedWaiver.error).toBe(PENDING_SETTLEMENT_ADJUSTMENT_ERROR);

    const confirm = await confirmRiderSettlement({ settlementId: pending.id });
    expect(confirm.success, confirm.success ? '' : confirm.error).toBe(true);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 0);
    const rows = await debtRows(rider.id);
    expect(rows).toHaveLength(2);
    const deduction = rows.find((r) => r.movement_type === 'settlement_earnings_deduction');
    expectMoney(deduction?.amount, 600);
    expectMoney(deduction?.balance_after, 0);

    // Cancel path on a fresh rider: cancelling releases the full reservation.
    const rider2 = await newRider();
    await setDebt(rider2.id, 928);
    await newEarning(rider2.id, 600);
    const reserve2 = await reserveRiderSettlement({ riderId: rider2.id });
    expect(reserve2.success, reserve2.success ? '' : reserve2.error).toBe(true);
    if (!reserve2.success) return;
    const pending2 = reserve2.data as { id: string };
    const cancel = await cancelRiderSettlement({ settlementId: pending2.id });
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);
    const afterCancel = await getRiderDebtHistory({ riderId: rider2.id });
    expect(afterCancel.success).toBe(true);
    if (afterCancel.success) {
      expectMoney(afterCancel.data.debt_reserved, 0);
      expectMoney(afterCancel.data.debt_adjustable, 928);
    }
    const fullWaiver = await recordDebtWaiver({
      riderId: rider2.id,
      amount: 928,
      reason: 'Full release after cancel',
      requestId: requestId(),
    });
    expect(fullWaiver.success, fullWaiver.success ? '' : fullWaiver.error).toBe(true);
    if (fullWaiver.success) expectMoney(fullWaiver.data.balance_after, 0);
  });

  it('returns the original entry for duplicate request ids and serializes concurrent submissions', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 100);
    await signInAdmin();

    const id = requestId();
    const first = await recordDebtRepayment({ riderId: rider.id, amount: 25, requestId: id });
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    expect(first.data.duplicate).toBe(false);
    const retry = await recordDebtRepayment({ riderId: rider.id, amount: 25, requestId: id });
    expect(retry.success, retry.success ? '' : retry.error).toBe(true);
    if (!retry.success) return;
    expect(retry.data.duplicate).toBe(true);
    expect(retry.data.id).toBe(first.data.id);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 75);
    expect(await debtRows(rider.id)).toHaveLength(1);

    // Three simultaneous distinct submissions of 30 against 75 outstanding:
    // exactly one must be refused, leaving 15 and two rows.
    const results = await Promise.all([
      recordDebtRepayment({ riderId: rider.id, amount: 30, requestId: requestId() }),
      recordDebtRepayment({ riderId: rider.id, amount: 30, requestId: requestId() }),
      recordDebtRepayment({ riderId: rider.id, amount: 30, requestId: requestId() }),
    ]);
    const successes = results.filter((r) => r.success);
    const failures = results.filter((r) => !r.success);
    expect(successes).toHaveLength(2);
    expect(failures).toHaveLength(1);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 15);
    expect(await debtRows(rider.id)).toHaveLength(3);

    // Duplicate concurrent double-tap returns the same entry.
    const rider2 = await newRider();
    await setDebt(rider2.id, 50);
    const dupId = requestId();
    const [d1, d2] = await Promise.all([
      recordDebtRepayment({ riderId: rider2.id, amount: 10, requestId: dupId }),
      recordDebtRepayment({ riderId: rider2.id, amount: 10, requestId: dupId }),
    ]);
    expect(d1.success && d2.success).toBe(true);
    if (d1.success && d2.success) expect(d1.data.id).toBe(d2.data.id);
    expect(await debtRows(rider2.id)).toHaveLength(1);
    expectMoney((await riderRow(rider2.id)).outstanding_penalty_debt, 40);
  });

  it('requires owner auth for posting/owner reads and limits riders to their own read-only history', async () => {
    const rider = await newRider();
    const other = await newRider();
    await setDebt(rider.id, 50);
    await setDebt(other.id, 75);
    await signInAdmin();

    const seeded = await recordDebtRepayment({ riderId: rider.id, amount: 10, requestId: requestId() });
    expect(seeded.success, seeded.success ? '' : seeded.error).toBe(true);

    // Unauthenticated owner action is refused.
    integrationRequest.reset();
    const unauth = await recordDebtRepayment({ riderId: rider.id, amount: 5, requestId: requestId() });
    expect(unauth.success).toBe(false);
    const unauthHistory = await getRiderDebtHistory({ riderId: rider.id });
    expect(unauthHistory.success).toBe(false);

    // Rider session cannot post as owner or read owner history action.
    const token = await mintRiderToken(rider);
    integrationRequest.setCookie('rider_session', token);
    const riderPost = await recordDebtRepayment({ riderId: rider.id, amount: 5, requestId: requestId() });
    expect(riderPost.success).toBe(false);
    const riderOwnerHistory = await getRiderDebtHistory({ riderId: rider.id });
    expect(riderOwnerHistory.success).toBe(false);

    // Rider can read own earnings/debt history only.
    const own = await getRiderEarningHistory(rider.id, token);
    expect(own.success, own.success ? '' : own.error).toBe(true);
    if (own.success) {
      expectMoney(own.data.outstandingPenaltyDebt, 40);
      expectMoney(own.data.debtHistory.debt_outstanding, 40);
      expect(own.data.debtHistory.movements).toHaveLength(1);
    }
    const cross = await getRiderEarningHistory(other.id, token);
    expect(cross.success).toBe(false);

    // Direct RPC is not executable by anon clients.
    const anonPost = await supabaseAnon.rpc('record_rider_debt_adjustment', {
      p_rider_id: rider.id,
      p_movement_type: 'repayment',
      p_amount: 1,
      p_client_request_id: requestId(),
      p_recorded_by_role: 'owner',
    });
    expect(anonPost.error).not.toBeNull();
    const anonHistory = await supabaseAnon.rpc('get_rider_debt_history', { p_rider_id: rider.id });
    expect(anonHistory.error).not.toBeNull();

    // Owner reads history; both roles agree.
    await signInAdmin();
    const ownerHistory = await history(rider.id);
    expectMoney(ownerHistory.balance, 40);
    expect(ownerHistory.movements).toHaveLength(1);
    const ownRiderToken = await mintRiderToken(rider);
    const riderRead = await getRiderEarningHistory(rider.id, ownRiderToken);
    expect(riderRead.success).toBe(true);
    if (riderRead.success) {
      expect(riderRead.data.debtHistory.balance).toBe(ownerHistory.balance);
      expect(riderRead.data.debtHistory.movements.map((m) => m.id)).toEqual(
        ownerHistory.movements.map((m) => m.id),
      );
    }
  });

  it('clearing debt lifts the debt offer lock while an overdue pending return still blocks, without deactivating or changing rider state', async () => {
    const rider = await newRider(true);
    await setDebt(rider.id, 60);
    await newReturn(rider.id, {
      status: 'pending',
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    });
    await signInAdmin();

    const lockedRow = await supabaseAdmin
      .from('riders')
      .select('is_online, is_active, outstanding_penalty_debt, order_returns(id, status, created_at)')
      .eq('id', rider.id)
      .single();
    expect(lockedRow.error).toBeNull();
    const beforeLock = resolveRiderProfileLock({
      outstandingPenaltyDebt: lockedRow.data?.outstanding_penalty_debt,
      returns: lockedRow.data?.order_returns as Array<{ status?: string | null; created_at?: string | null }>,
    });
    expect(beforeLock.locked).toBe(true);
    expect(beforeLock.reason).toBe('debt');

    const waive = await recordDebtWaiver({
      riderId: rider.id,
      amount: 60,
      reason: 'Clear debt for unlock check',
      requestId: requestId(),
    });
    expect(waive.success, waive.success ? '' : waive.error).toBe(true);

    const afterRow = await supabaseAdmin
      .from('riders')
      .select('is_online, is_active, outstanding_penalty_debt, order_returns(id, status, created_at)')
      .eq('id', rider.id)
      .single();
    expect(afterRow.error).toBeNull();
    const afterLock = resolveRiderProfileLock({
      outstandingPenaltyDebt: afterRow.data?.outstanding_penalty_debt,
      returns: afterRow.data?.order_returns as Array<{ status?: string | null; created_at?: string | null }>,
    });
    expect(afterLock.locked).toBe(true);
    expect(afterLock.reason).toBe('overdue_return');
    expectMoney(afterLock.outstandingPenaltyDebt, 0);

    const row = await riderRow(rider.id);
    expect(row.is_active).toBe(true);
    expect(row.is_online).toBe(true);
    expectMoney(row.outstanding_penalty_debt, 0);
  });

  it('clearing the last debt with no other restriction restores offer eligibility without touching rider state', async () => {
    const rider = await newRider(true);
    await setDebt(rider.id, 60);
    const earningOrderId = await newEarning(rider.id, 45);
    const activeOrderId = await newEarning(rider.id, 30, {
      orderStatus: 'out_for_delivery',
      deliveredAt: undefined,
      pickupOtpVerifiedAt: new Date().toISOString(),
      riderEarning: 30,
      riderBasePay: 30,
    });
    const returnId = await newReturn(rider.id, {
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    await signInAdmin();

    const lockInputBefore = await supabaseAdmin
      .from('riders')
      .select('is_online, is_active, outstanding_penalty_debt, order_returns(id, status, created_at)')
      .eq('id', rider.id)
      .single();
    const lockBefore = resolveRiderProfileLock({
      outstandingPenaltyDebt: lockInputBefore.data?.outstanding_penalty_debt,
      returns: lockInputBefore.data?.order_returns as Array<{ status?: string | null; created_at?: string | null }>,
    });
    expect(lockBefore.locked).toBe(true);
    expect(lockBefore.reason).toBe('debt');

    const earningsBeforeRes = await supabaseAdmin
      .from('rider_earnings')
      .select('*')
      .eq('rider_id', rider.id)
      .order('created_at', { ascending: true });
    expect(earningsBeforeRes.error).toBeNull();
    const ordersBefore = await supabaseAdmin
      .from('orders')
      .select('id, order_status')
      .in('id', [earningOrderId, activeOrderId])
      .order('id');
    const returnsBefore = await supabaseAdmin
      .from('order_returns')
      .select('id, status, penalty_amount')
      .eq('id', returnId)
      .single();

    const waive = await recordDebtWaiver({
      riderId: rider.id,
      amount: 60,
      reason: 'Final debt cleared',
      requestId: requestId(),
    });
    expect(waive.success, waive.success ? '' : waive.error).toBe(true);

    const lockInputAfter = await supabaseAdmin
      .from('riders')
      .select('is_online, is_active, outstanding_penalty_debt, order_returns(id, status, created_at)')
      .eq('id', rider.id)
      .single();
    const lockAfter = resolveRiderProfileLock({
      outstandingPenaltyDebt: lockInputAfter.data?.outstanding_penalty_debt,
      returns: lockInputAfter.data?.order_returns as Array<{ status?: string | null; created_at?: string | null }>,
    });
    expect(lockAfter.locked).toBe(false);
    expect(lockAfter.reason).toBeNull();
    expectMoney(lockAfter.outstandingPenaltyDebt, 0);

    const row = await riderRow(rider.id);
    expect(row.is_active).toBe(true);
    expect(row.is_online).toBe(true);
    expectMoney(row.outstanding_penalty_debt, 0);

    const earningsAfterRes = await supabaseAdmin
      .from('rider_earnings')
      .select('*')
      .eq('rider_id', rider.id)
      .order('created_at', { ascending: true });
    expect(earningsAfterRes.data).toEqual(earningsBeforeRes.data);
    const ordersAfter = await supabaseAdmin
      .from('orders')
      .select('id, order_status')
      .in('id', [earningOrderId, activeOrderId])
      .order('id');
    expect(ordersAfter.data).toEqual(ordersBefore.data);
    const returnsAfter = await supabaseAdmin
      .from('order_returns')
      .select('id, status, penalty_amount')
      .eq('id', returnId)
      .single();
    expect(returnsAfter.data).toEqual(returnsBefore.data);
  });

  it('keeps recorded movement facts immutable', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 30);
    await signInAdmin();
    const repay = await recordDebtRepayment({ riderId: rider.id, amount: 10, requestId: requestId() });
    expect(repay.success, repay.success ? '' : repay.error).toBe(true);
    if (!repay.success) return;

    const update = await supabaseAdmin
      .from('rider_debt_movements')
      .update({ reason: 'tampered' })
      .eq('id', repay.data.id);
    expect(update.error).not.toBeNull();
    const del = await supabaseAdmin.from('rider_debt_movements').delete().eq('id', repay.data.id);
    expect(del.error).not.toBeNull();
    expect(await debtRows(rider.id)).toHaveLength(1);
  });
});

describe('spec #225 workstream C debt corrections (#244)', () => {
  beforeAll(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    await signInAdmin();
    for (const id of createdReturnIds.splice(0)) {
      await supabaseAdmin.from('order_returns').delete().eq('id', id);
    }
    for (const id of createdOrderIds.splice(0)) await deleteOrder(id);
    for (const phone of phones.splice(0)) await deleteCustomerByPhones([phone]);
    for (const riderId of createdRiderIds.splice(0)) await deleteRider(riderId);
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    for (const riderId of createdRiderIds) await deleteRider(riderId);
  });

  it('corrects a repayment with a signed negative adjustment, mandatory reason and original-entry link without changing the original row', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 200);
    await signInAdmin();

    const repay = await recordDebtRepayment({
      riderId: rider.id,
      amount: 100,
      note: 'Cash received',
      requestId: requestId(),
    });
    expect(repay.success, repay.success ? '' : repay.error).toBe(true);
    if (!repay.success) return;
    const originalBefore = (await debtRows(rider.id)).find((row) => row.id === repay.data.id)!;
    expect(originalBefore).toBeTruthy();

    const correction = await recordDebtCorrection({
      riderId: rider.id,
      amount: -40,
      reason: 'Receipt was corrected at reconciliation',
      referenceKind: 'entry',
      referenceId: repay.data.id,
      requestId: requestId(),
    });
    expect(correction.success, correction.success ? '' : correction.error).toBe(true);
    if (!correction.success) return;
    expectMoney(correction.data.balance_after, 60);
    expectMoney(correction.data.amount, -40);
    expectMoney(correction.data.signed_amount, -40);
    expect(correction.data.original_entry_id).toBe(repay.data.id);
    expect(correction.data.reference_kind).toBe('entry');
    expect(correction.data.reference_id).toBe(repay.data.id);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 60);

    const originalAfter = (await debtRows(rider.id)).find((row) => row.id === repay.data.id)!;
    expect(originalAfter).toEqual(originalBefore);

    const debtHistory = await history(rider.id);
    expect(debtHistory.movements.map((m) => m.movement_type)).toEqual(['correction', 'repayment']);
    expect(debtHistory.movements[0]).toMatchObject({
      id: correction.data.id,
      original_entry_id: repay.data.id,
      reference_kind: 'entry',
      reference_id: repay.data.id,
      reason: 'Receipt was corrected at reconciliation',
    });
    expectMoney(debtHistory.movements[0].running_balance, 60);
    expectMoney(debtHistory.movements[1].running_balance, 100);
    const entryOption = debtHistory.references.find(
      (ref) => ref.kind === 'entry' && ref.id === repay.data.id,
    );
    expect(entryOption).toBeTruthy();
    expect(entryOption?.movement_type).toBe('repayment');
    expectMoney(entryOption?.amount, 100);

    // Rider read shows the same correction linked to the same original entry.
    const token = await mintRiderToken(rider);
    const riderRead = await getRiderEarningHistory(rider.id, token);
    expect(riderRead.success, riderRead.success ? '' : riderRead.error).toBe(true);
    if (riderRead.success) {
      expect(riderRead.data.debtHistory.movements.map((m) => m.movement_type)).toEqual([
        'correction',
        'repayment',
      ]);
      expect(riderRead.data.debtHistory.movements[0].original_entry_id).toBe(repay.data.id);
      expectMoney(riderRead.data.debtHistory.balance, 60);
    }
  });

  it('positive correction increases debt after a confirmed settlement while leaving settlement and payment facts unchanged', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 928);
    await newEarning(rider.id, 600);
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as { id: string };
    const confirm = await confirmRiderSettlement({ settlementId: pending.id });
    expect(confirm.success, confirm.success ? '' : confirm.error).toBe(true);
    if (!confirm.success) return;
    expectMoney((confirm.data as { debt_out: number }).debt_out, 328);

    const snapshotBefore = await supabaseAdmin
      .from('rider_settlement_requests')
      .select('*')
      .eq('id', pending.id)
      .single();
    const paymentsBefore = await supabaseAdmin
      .from('rider_payments')
      .select('*')
      .eq('rider_id', rider.id);
    expect(snapshotBefore.error).toBeNull();
    expect(paymentsBefore.error).toBeNull();

    const correction = await recordDebtCorrection({
      riderId: rider.id,
      amount: 40,
      reason: 'Earlier penalty was under-recorded',
      referenceKind: 'settlement',
      referenceId: pending.id,
      requestId: requestId(),
    });
    expect(correction.success, correction.success ? '' : correction.error).toBe(true);
    if (!correction.success) return;
    expectMoney(correction.data.balance_after, 368);
    expectMoney(correction.data.signed_amount, 40);
    expect(correction.data.settlement_id).toBe(pending.id);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 368);

    const snapshotAfter = await supabaseAdmin
      .from('rider_settlement_requests')
      .select('*')
      .eq('id', pending.id)
      .single();
    const paymentsAfter = await supabaseAdmin
      .from('rider_payments')
      .select('*')
      .eq('rider_id', rider.id);
    expect(snapshotAfter.data).toEqual(snapshotBefore.data);
    expect(paymentsAfter.data).toEqual(paymentsBefore.data);

    const debtHistory = await history(rider.id);
    expect(debtHistory.movements.map((m) => m.movement_type)).toEqual([
      'correction',
      'settlement_earnings_deduction',
    ]);
    expectMoney(debtHistory.movements[0].running_balance, 368);
    expectMoney(debtHistory.movements[1].running_balance, 328);
  });

  it('negative corrections respect pending reservation and cannot reduce debt below zero', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 928);
    await newEarning(rider.id, 600);
    await signInAdmin();

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success, reserve.success ? '' : reserve.error).toBe(true);
    if (!reserve.success) return;
    const pending = reserve.data as { id: string };

    const refused = await recordDebtCorrection({
      riderId: rider.id,
      amount: -400,
      reason: 'Too large while reserved',
      referenceKind: 'settlement',
      referenceId: pending.id,
      requestId: requestId(),
    });
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error).toBe(PENDING_SETTLEMENT_ADJUSTMENT_ERROR);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 928);

    const allowed = await recordDebtCorrection({
      riderId: rider.id,
      amount: -328,
      reason: 'Reduces only adjustable debt',
      referenceKind: 'settlement',
      referenceId: pending.id,
      requestId: requestId(),
    });
    expect(allowed.success, allowed.success ? '' : allowed.error).toBe(true);
    if (!allowed.success) return;
    expectMoney(allowed.data.balance_after, 600);
    expectMoney(allowed.data.debt_reserved, 600);
    expectMoney(allowed.data.debt_adjustable, 0);

    const blockedAgain = await recordDebtCorrection({
      riderId: rider.id,
      amount: -0.01,
      reason: 'Reserved debt is unavailable',
      referenceKind: 'settlement',
      referenceId: pending.id,
      requestId: requestId(),
    });
    expect(blockedAgain.success).toBe(false);
    if (!blockedAgain.success) expect(blockedAgain.error).toBe(PENDING_SETTLEMENT_ADJUSTMENT_ERROR);

    // Positive corrections are additive and still leave the reservation intact.
    const increase = await recordDebtCorrection({
      riderId: rider.id,
      amount: 50,
      reason: 'Additional penalty correction',
      referenceKind: 'settlement',
      referenceId: pending.id,
      requestId: requestId(),
    });
    expect(increase.success, increase.success ? '' : increase.error).toBe(true);
    if (increase.success) {
      expectMoney(increase.data.balance_after, 650);
      expectMoney(increase.data.debt_reserved, 600);
      expectMoney(increase.data.debt_adjustable, 50);
    }

    const confirm = await confirmRiderSettlement({ settlementId: pending.id });
    expect(confirm.success, confirm.success ? '' : confirm.error).toBe(true);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 50);

    // Cannot reduce below zero after the settlement.
    const belowZero = await recordDebtCorrection({
      riderId: rider.id,
      amount: -50.01,
      reason: 'Below zero',
      referenceKind: 'settlement',
      referenceId: pending.id,
      requestId: requestId(),
    });
    expect(belowZero.success).toBe(false);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 50);
  });

  it('refuses corrections missing reason or reference, referencing another rider, or without owner auth', async () => {
    const rider = await newRider();
    const other = await newRider();
    await setDebt(rider.id, 100);
    await setDebt(other.id, 50);
    await signInAdmin();

    const otherRepay = await recordDebtRepayment({
      riderId: other.id,
      amount: 10,
      requestId: requestId(),
    });
    expect(otherRepay.success, otherRepay.success ? '' : otherRepay.error).toBe(true);
    if (!otherRepay.success) return;

    const noReason = await recordDebtCorrection({
      riderId: rider.id,
      amount: -10,
      reason: '  ',
      referenceKind: 'entry',
      referenceId: otherRepay.data.id,
      requestId: requestId(),
    });
    expect(noReason.success).toBe(false);
    if (!noReason.success) expect(noReason.error).toMatch(/reason/i);

    const noReference = await recordDebtCorrection({
      riderId: rider.id,
      amount: -10,
      reason: 'Missing reference',
      referenceKind: '' as 'entry',
      referenceId: '',
      requestId: requestId(),
    });
    expect(noReference.success).toBe(false);

    const otherRiderReference = await recordDebtCorrection({
      riderId: rider.id,
      amount: -10,
      reason: 'Wrong rider reference',
      referenceKind: 'entry',
      referenceId: otherRepay.data.id,
      requestId: requestId(),
    });
    expect(otherRiderReference.success).toBe(false);
    if (!otherRiderReference.success) expect(otherRiderReference.error).toMatch(/not found for this rider/i);

    const zero = await recordDebtCorrection({
      riderId: rider.id,
      amount: 0,
      reason: 'Zero correction',
      referenceKind: 'entry',
      referenceId: otherRepay.data.id,
      requestId: requestId(),
    });
    expect(zero.success).toBe(false);

    // Unauthenticated and rider sessions are refused.
    const entry = await recordDebtRepayment({ riderId: rider.id, amount: 10, requestId: requestId() });
    expect(entry.success, entry.success ? '' : entry.error).toBe(true);
    if (!entry.success) return;
    const token = await mintRiderToken(rider);
    integrationRequest.reset();
    integrationRequest.setCookie('rider_session', token);
    const riderPost = await recordDebtCorrection({
      riderId: rider.id,
      amount: 5,
      reason: 'Rider cannot post',
      referenceKind: 'entry',
      referenceId: entry.data.id,
      requestId: requestId(),
    });
    expect(riderPost.success).toBe(false);

    integrationRequest.reset();
    const unauth = await recordDebtCorrection({
      riderId: rider.id,
      amount: 5,
      reason: 'No auth',
      referenceKind: 'entry',
      referenceId: entry.data.id,
      requestId: requestId(),
    });
    expect(unauth.success).toBe(false);

    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 90);
    expect((await debtRows(rider.id)).filter((r) => r.movement_type === 'correction')).toHaveLength(0);
  });

  it('deduplicates correction retries and serializes concurrent corrections on the rider balance', async () => {
    const rider = await newRider();
    await setDebt(rider.id, 100);
    await signInAdmin();

    const repay = await recordDebtRepayment({ riderId: rider.id, amount: 10, requestId: requestId() });
    expect(repay.success, repay.success ? '' : repay.error).toBe(true);
    if (!repay.success) return;
    // Debt is now 90.

    const correctionRequestId = requestId();
    const first = await recordDebtCorrection({
      riderId: rider.id,
      amount: 10,
      reason: 'Restore under-recorded debt',
      referenceKind: 'entry',
      referenceId: repay.data.id,
      requestId: correctionRequestId,
    });
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    expect(first.data.duplicate).toBe(false);

    const retry = await recordDebtCorrection({
      riderId: rider.id,
      amount: 10,
      reason: 'Restore under-recorded debt',
      referenceKind: 'entry',
      referenceId: repay.data.id,
      requestId: correctionRequestId,
    });
    expect(retry.success, retry.success ? '' : retry.error).toBe(true);
    if (retry.success) {
      expect(retry.data.duplicate).toBe(true);
      expect(retry.data.id).toBe(first.data.id);
    }
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 100);
    expect((await debtRows(rider.id)).filter((r) => r.movement_type === 'correction')).toHaveLength(1);

    // Two simultaneous −60 corrections against ₹100: one succeeds (leaving 40),
    // the other is refused because it would exceed the remaining balance.
    const results = await Promise.all([
      recordDebtCorrection({
        riderId: rider.id,
        amount: -60,
        reason: 'Concurrent one',
        referenceKind: 'entry',
        referenceId: repay.data.id,
        requestId: requestId(),
      }),
      recordDebtCorrection({
        riderId: rider.id,
        amount: -60,
        reason: 'Concurrent two',
        referenceKind: 'entry',
        referenceId: repay.data.id,
        requestId: requestId(),
      }),
    ]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(results.filter((r) => !r.success)).toHaveLength(1);
    expectMoney((await riderRow(rider.id)).outstanding_penalty_debt, 40);
    expect((await debtRows(rider.id)).filter((r) => r.movement_type === 'correction')).toHaveLength(2);
  });
});
