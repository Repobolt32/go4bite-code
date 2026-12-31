import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  confirmRiderSettlement,
  getRiderSettlementOverview,
  getSettlementHistory,
  reserveRiderSettlement,
} from '@/app/actions/settlementActions';
import { readRiderEarningsHistory } from '@/lib/riderEarningsRead';
import { mintAdminToken } from '../support/auth';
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

const TAG = `IT-CUTOVER-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const createdRunIds: string[] = [];
const phones: string[] = [];

interface CutoverSummary {
  run_id: string;
  earnings_inserted: number;
  ambiguous_earnings_held: number;
  underrecorded_legacy_earnings_held: number;
  legacy_settlements_mirrored: number;
  payments_created: number;
  earning_allocations_created: number;
  penalty_allocations_created: number;
  discrepancy_count: number;
  active_payment_authority: string;
}

interface ReconciliationFinding {
  category: string;
  severity: string;
  rider_id: string | null;
  legacy_settlement_id: string | null;
  source_kind: string | null;
  source_id: string | null;
  amount: number | null;
  detail: Record<string, unknown>;
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newRider(name = 'RIDER') {
  const rider = await createRider({
    name: `${TAG}-${name}-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(riderId: string, overrides: Partial<SeedOrderInput> = {}) {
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
    riderEarning: 30,
    riderBasePay: 30,
    riderReturnPay: 0,
    riderPeakPay: 0,
    distanceKm: 3,
    deliveredAt: '2026-11-03T06:00:00.000Z',
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function seedLegacySettlement(input: {
  riderId: string;
  weekStart: string;
  weekEnd: string;
  totalDeliveries?: number;
  totalEarnings: number;
  totalBonus?: number;
  totalAmount: number;
  settledAt: string;
  notes?: string;
}) {
  const { data, error } = await supabaseAdmin
    .from('rider_settlements')
    .insert({
      rider_id: input.riderId,
      week_start: input.weekStart,
      week_end: input.weekEnd,
      total_deliveries: input.totalDeliveries ?? 0,
      total_earnings: input.totalEarnings,
      total_bonus: input.totalBonus ?? 0,
      total_amount: input.totalAmount,
      delivered_base_pay: 0,
      delivered_return_pay: 0,
      delivered_peak_pay: 0,
      notes: input.notes ?? `${TAG} legacy`,
      settled_at: input.settledAt,
    })
    .select('*')
    .single();
  if (error || !data) throw new Error(`seed legacy settlement failed: ${error?.message ?? 'no row'}`);
  return data as Record<string, unknown> & { id: string };
}

async function seedPenaltyReturn(
  riderId: string,
  input: {
    penaltyAmount: number;
    penaltyAppliedAt?: string | null;
    penaltyAppliedSettlementId?: string | null;
    orderOverrides?: Partial<SeedOrderInput>;
  },
) {
  const orderId = await newOrder(riderId, {
    orderStatus: 'cancelled',
    riderEarning: null,
    riderBasePay: null,
    riderReturnPay: null,
    riderPeakPay: null,
    deliveredAt: null,
    updatedAt: '2026-11-20T06:00:00.000Z',
    cancellationStage: null,
    ...input.orderOverrides,
  });
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .insert({
      order_id: orderId,
      rider_id: riderId,
      status: 'returned',
      return_leg_earning: 0,
      penalty_amount: input.penaltyAmount,
      penalty_reason: `${TAG} penalty`,
      confirmed_at: '2026-11-20T06:00:00.000Z',
      penalty_applied_at: input.penaltyAppliedAt ?? null,
      penalty_applied_settlement_id: input.penaltyAppliedSettlementId ?? null,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`seed penalty return failed: ${error?.message ?? 'no row'}`);
  return data.id as string;
}

async function simulatePreLedgerEarnings(riderId: string): Promise<void> {
  const { error } = await supabaseAdmin.from('rider_earnings').delete().eq('rider_id', riderId);
  if (error) throw new Error(`delete pre-ledger earnings failed: ${error.message}`);
}

async function runCutover(riderId: string): Promise<CutoverSummary> {
  const { data, error } = await supabaseAdmin.rpc('run_rider_settlement_cutover', {
    p_rider_ids: [riderId],
  });
  if (error) throw new Error(`cutover failed: ${error.message}`);
  const summary = data as unknown as CutoverSummary;
  if (summary.run_id) createdRunIds.push(summary.run_id);
  return summary;
}

async function reconciliation(riderId: string): Promise<ReconciliationFinding[]> {
  const { data, error } = await supabaseAdmin.rpc('get_rider_settlement_reconciliation', {
    p_rider_ids: [riderId],
  });
  if (error) throw new Error(`reconciliation failed: ${error.message}`);
  return (data ?? []) as unknown as ReconciliationFinding[];
}

async function position(riderId: string) {
  const { data, error } = await supabaseAdmin.rpc('get_rider_settlement_position', {
    p_rider_id: riderId,
  });
  if (error) throw new Error(`position failed: ${error.message}`);
  return data as unknown as {
    outstanding_earnings: number;
    held_earnings: number;
    held_count: number;
    unapplied_penalties: number;
    debt_outstanding: number;
    cash_payable: number;
    confirmed_paid_total: number;
    confirmed_payments_count: number;
    pending: { id: string } | null;
    last_payment: { amount: number; confirmed_by: string | null; confirmed_at: string } | null;
  };
}

async function factsFor(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_earnings')
    .select('*')
    .eq('rider_id', riderId)
    .order('source_kind', { ascending: true });
  if (error) throw new Error(`facts read failed: ${error.message}`);
  return data ?? [];
}

async function requestsFor(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_settlement_requests')
    .select('*')
    .eq('rider_id', riderId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`requests read failed: ${error.message}`);
  return data ?? [];
}

async function paymentsFor(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('rider_payments')
    .select('*')
    .eq('rider_id', riderId)
    .order('confirmed_at', { ascending: true });
  if (error) throw new Error(`payments read failed: ${error.message}`);
  return data ?? [];
}

async function allocationsFor(riderId: string) {
  const { data: requests } = await supabaseAdmin
    .from('rider_settlement_requests')
    .select('id')
    .eq('rider_id', riderId);
  const ids = (requests ?? []).map((r) => r.id as string);
  if (ids.length === 0) return [];
  const { data, error } = await supabaseAdmin
    .from('rider_settlement_allocations')
    .select('*')
    .in('settlement_id', ids);
  if (error) throw new Error(`allocations read failed: ${error.message}`);
  return data ?? [];
}

async function riderRow(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_settled, outstanding_penalty_debt, total_earnings')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`rider row failed: ${error?.message ?? 'no row'}`);
  return data as { total_settled: number; outstanding_penalty_debt: number; total_earnings: number };
}

describe('spec #219 ticket #224 settlement cutover', () => {
  beforeAll(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    await signInAdmin();
    for (const runId of createdRunIds.splice(0)) {
      await supabaseAdmin.from('rider_settlement_cutover_runs').delete().eq('id', runId);
    }
    for (const id of createdOrderIds.splice(0)) await deleteOrder(id);
    for (const phone of phones.splice(0)) await deleteCustomerByPhones([phone]);
    for (const riderId of createdRiderIds.splice(0)) await deleteRider(riderId);
  });

  afterAll(async () => {
    for (const runId of createdRunIds) {
      await supabaseAdmin.from('rider_settlement_cutover_runs').delete().eq('id', runId);
    }
    for (const id of createdOrderIds) await deleteOrder(id);
    for (const riderId of createdRiderIds) await deleteRider(riderId);
  });

  it('mirrors legacy settlements, preserves originals and applied deductions, and repeats without duplicates', async () => {
    const rider = await newRider('MIRROR');
    const orderA = await newOrder(rider.id, {
      riderEarning: 300,
      riderBasePay: 260,
      riderReturnPay: 20,
      riderPeakPay: 20,
      deliveredAt: '2026-11-03T06:00:00.000Z',
    });
    const orderB = await newOrder(rider.id, {
      riderEarning: 200,
      riderBasePay: null,
      riderReturnPay: null,
      riderPeakPay: null,
      deliveredAt: '2026-11-04T06:00:00.000Z',
    });
    const orderC = await newOrder(rider.id, {
      riderEarning: 200,
      riderBasePay: 200,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-10T06:00:00.000Z',
    });
    const legacy = await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-02',
      weekEnd: '2026-11-08',
      totalDeliveries: 2,
      totalEarnings: 500,
      totalAmount: 400,
      settledAt: '2026-11-09T04:00:00.000Z',
      notes: `${TAG} legacy week 1`,
    });
    const appliedPenalty = await seedPenaltyReturn(rider.id, {
      penaltyAmount: 100,
      penaltyAppliedAt: '2026-11-09T04:00:00.000Z',
      penaltyAppliedSettlementId: legacy.id as string,
    });
    await seedPenaltyReturn(rider.id, { penaltyAmount: 50 });
    await supabaseAdmin
      .from('riders')
      .update({ outstanding_penalty_debt: 30, total_settled: 400, total_earnings: 500 })
      .eq('id', rider.id);
    await simulatePreLedgerEarnings(rider.id);

    const originalOrders = await supabaseAdmin
      .from('orders')
      .select('id, order_status, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, delivered_at, deleted_at')
      .in('id', [orderA, orderB, orderC])
      .order('id');
    const originalPenalty = await supabaseAdmin
      .from('order_returns')
      .select('id, penalty_amount, penalty_applied_at, penalty_applied_settlement_id')
      .eq('id', appliedPenalty)
      .single();
    const originalLegacy = await supabaseAdmin
      .from('rider_settlements')
      .select('*')
      .eq('id', legacy.id)
      .single();
    const originalRider = await riderRow(rider.id);

    const first = await runCutover(rider.id);
    expect(first.earnings_inserted).toBe(3);
    expect(first.ambiguous_earnings_held).toBe(0);
    expect(first.underrecorded_legacy_earnings_held).toBe(0);
    expect(first.legacy_settlements_mirrored).toBe(1);
    expect(first.payments_created).toBe(1);
    expect(first.earning_allocations_created).toBe(2);
    expect(first.penalty_allocations_created).toBe(1);
    expect(first.active_payment_authority).toBe('rider_settlement_requests');

    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(3);
    const factA = facts.find((f) => f.source_id === orderA);
    expect(factA).toMatchObject({
      source_kind: 'delivery',
      amount: 300,
      base_pay: 260,
      return_pay: 20,
      peak_pay: 20,
      components_known: true,
      needs_review: false,
    });
    const factB = facts.find((f) => f.source_id === orderB);
    expect(factB).toMatchObject({
      source_kind: 'delivery',
      amount: 200,
      base_pay: null,
      return_pay: null,
      peak_pay: null,
      components_known: false,
      needs_review: false,
    });
    const factC = facts.find((f) => f.source_id === orderC);
    expect(factC).toMatchObject({ amount: 200, needs_review: false });

    const requests = await requestsFor(rider.id);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      status: 'confirmed',
      origin: 'legacy_cutover',
      legacy_settlement_id: legacy.id,
      earnings_total: 500,
      penalties_total: 100,
      cash_amount: 400,
      confirmed_by: 'legacy_cutover',
      confirmed_at: '2026-11-09T04:00:00+00:00',
    });

    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      settlement_id: requests[0].id,
      amount: 400,
      confirmed_by: 'legacy_cutover',
      confirmed_at: '2026-11-09T04:00:00+00:00',
    });

    const allocations = await allocationsFor(rider.id);
    const earningAllocs = allocations.filter((a) => a.kind === 'earning');
    expect(earningAllocs).toHaveLength(2);
    expect(earningAllocs.map((a) => a.earning_id).sort()).toEqual(
      [factA!.id, factB!.id].sort(),
    );
    const penaltyAllocs = allocations.filter((a) => a.kind === 'penalty');
    expect(penaltyAllocs).toHaveLength(1);
    expect(penaltyAllocs[0]).toMatchObject({ penalty_return_id: appliedPenalty, amount: 100 });

    const ledgerPosition = await position(rider.id);
    expect(Number(ledgerPosition.outstanding_earnings)).toBe(200);
    expect(Number(ledgerPosition.held_earnings)).toBe(0);
    expect(Number(ledgerPosition.unapplied_penalties)).toBe(50);
    expect(Number(ledgerPosition.debt_outstanding)).toBe(30);
    expect(Number(ledgerPosition.cash_payable)).toBe(120);
    expect(Number(ledgerPosition.confirmed_paid_total)).toBe(400);
    expect(ledgerPosition.last_payment?.confirmed_by).toBe('legacy_cutover');

    // Protected originals and opening balances are untouched.
    const afterOrders = await supabaseAdmin
      .from('orders')
      .select('id, order_status, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, delivered_at, deleted_at')
      .in('id', [orderA, orderB, orderC])
      .order('id');
    expect(afterOrders.data).toEqual(originalOrders.data);
    const afterPenalty = await supabaseAdmin
      .from('order_returns')
      .select('id, penalty_amount, penalty_applied_at, penalty_applied_settlement_id')
      .eq('id', appliedPenalty)
      .single();
    expect(afterPenalty.data).toEqual(originalPenalty.data);
    const afterLegacy = await supabaseAdmin
      .from('rider_settlements')
      .select('*')
      .eq('id', legacy.id)
      .single();
    expect(afterLegacy.data).toEqual(originalLegacy.data);
    expect(await riderRow(rider.id)).toEqual(originalRider);

    const findings = await reconciliation(rider.id);
    expect(findings.filter((f) => f.severity === 'review')).toEqual([]);
    expect(findings.map((f) => f.category)).toEqual(['unknown_components']);
    expect(findings[0].source_id).toBe(factB!.id);
    expect(findings[0].amount).toBe(200);

    // Repeat creates no facts, allocations or payments.
    const repeated = await runCutover(rider.id);
    expect(repeated.earnings_inserted).toBe(0);
    expect(repeated.ambiguous_earnings_held).toBe(0);
    expect(repeated.underrecorded_legacy_earnings_held).toBe(0);
    expect(repeated.legacy_settlements_mirrored).toBe(0);
    expect(repeated.payments_created).toBe(0);
    expect(repeated.earning_allocations_created).toBe(0);
    expect(repeated.penalty_allocations_created).toBe(0);
    expect(repeated.discrepancy_count).toBe(first.discrepancy_count);
    expect(await factsFor(rider.id)).toHaveLength(3);
    expect(await requestsFor(rider.id)).toHaveLength(1);
    expect(await paymentsFor(rider.id)).toHaveLength(1);
    expect(await allocationsFor(rider.id)).toHaveLength(3);
  });

  it('keeps a disputed ₹1,000 visible for review while a separate verified ₹500 settles, and blocks legacy overwrite', async () => {
    const rider = await newRider('DISPUTE');
    // Disputed historical earning: known ₹1,000 but no recorded delivery instant.
    await newOrder(rider.id, {
      riderEarning: 1000,
      riderBasePay: 1000,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: null,
    });
    const legacy = await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-02',
      weekEnd: '2026-11-08',
      totalDeliveries: 1,
      totalEarnings: 1000,
      totalAmount: 1000,
      settledAt: '2026-11-09T04:00:00.000Z',
      notes: `${TAG} legacy disputed`,
    });
    // Separate verified earning: ₹600 known, with a known ₹100 penalty -> ₹500.
    await newOrder(rider.id, {
      riderEarning: 600,
      riderBasePay: 600,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-17T06:00:00.000Z',
    });
    await seedPenaltyReturn(rider.id, { penaltyAmount: 100 });
    await supabaseAdmin
      .from('riders')
      .update({ total_settled: 1000, outstanding_penalty_debt: 0 })
      .eq('id', rider.id);
    await simulatePreLedgerEarnings(rider.id);

    const summary = await runCutover(rider.id);
    expect(summary.earnings_inserted).toBe(2);
    expect(summary.legacy_settlements_mirrored).toBe(1);
    expect(summary.payments_created).toBe(1);
    expect(summary.earning_allocations_created).toBe(0);

    const before = await position(rider.id);
    expect(Number(before.outstanding_earnings)).toBe(600);
    expect(Number(before.held_earnings)).toBe(1000);
    expect(Number(before.held_count)).toBe(1);
    expect(Number(before.unapplied_penalties)).toBe(100);
    expect(Number(before.cash_payable)).toBe(500);
    expect(Number(before.confirmed_paid_total)).toBe(1000);

    const findings = await reconciliation(rider.id);
    const categories = findings.map((f) => f.category).sort();
    expect(categories).toEqual([
      'legacy_earning_allocation_variance',
      'legacy_recomputed_earnings_variance',
      'missing_earning_date',
    ]);

    await signInAdmin();
    const overviewBefore = await getRiderSettlementOverview();
    expect(overviewBefore.success).toBe(true);
    if (overviewBefore.success) {
      const row = (overviewBefore.data as Array<{
        rider_id: string;
        outstanding_earnings: number;
        held_earnings: number;
        cash_payable: number;
        debt_outstanding: number;
      }>).find((r) => r.rider_id === rider.id);
      expect(row).toBeDefined();
      expect(Number(row!.outstanding_earnings)).toBe(600);
      expect(Number(row!.held_earnings)).toBe(1000);
      expect(Number(row!.cash_payable)).toBe(500);
      expect(Number(row!.debt_outstanding)).toBe(0);
    }

    const reserved = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserved.success, reserved.success ? '' : reserved.error).toBe(true);
    if (!reserved.success) return;
    const snapshot = reserved.data as { id: string; earnings_total: number; penalties_total: number; cash_amount: number };
    expect(Number(snapshot.earnings_total)).toBe(600);
    expect(Number(snapshot.penalties_total)).toBe(100);
    expect(Number(snapshot.cash_amount)).toBe(500);

    const confirmed = await confirmRiderSettlement({ settlementId: snapshot.id });
    expect(confirmed.success, confirmed.success ? '' : confirmed.error).toBe(true);
    const retried = await confirmRiderSettlement({ settlementId: snapshot.id });
    expect(retried.success).toBe(true);

    const after = await position(rider.id);
    expect(Number(after.outstanding_earnings)).toBe(0);
    expect(Number(after.held_earnings)).toBe(1000);
    expect(Number(after.held_count)).toBe(1);
    expect(Number(after.unapplied_penalties)).toBe(0);
    expect(Number(after.debt_outstanding)).toBe(0);
    expect(Number(after.cash_payable)).toBe(0);
    expect(Number(after.confirmed_paid_total)).toBe(1500);
    expect(Number(after.confirmed_payments_count)).toBe(2);

    const payments = await paymentsFor(rider.id);
    expect(payments).toHaveLength(2);
    expect(payments.map((p) => Number(p.amount)).sort((a, b) => a - b)).toEqual([500, 1000]);

    // Rider read agrees with the owner read and shows legacy origin.
    const riderRead = await readRiderEarningsHistory(rider.id);
    expect(riderRead.success).toBe(true);
    if (riderRead.success) {
      expect(Number(riderRead.data.position?.held_earnings)).toBe(1000);
      expect(Number(riderRead.data.position?.held_count)).toBe(1);
      expect(Number(riderRead.data.position?.confirmed_paid_total)).toBe(1500);
      expect(riderRead.data.paymentHistory).toHaveLength(2);
      const legacyPayment = riderRead.data.paymentHistory.find((p) => p.origin === 'legacy_cutover');
      const livePayment = riderRead.data.paymentHistory.find((p) => p.origin === 'live');
      expect(Number(legacyPayment?.amount)).toBe(1000);
      expect(legacyPayment?.confirmed_at).toBe('2026-11-09T04:00:00+00:00');
      expect(Number(livePayment?.amount)).toBe(500);
      expect(Number(livePayment?.earnings_total)).toBe(600);
      expect(Number(livePayment?.penalties_total)).toBe(100);
    }

    const overviewAfter = await getRiderSettlementOverview();
    expect(overviewAfter.success).toBe(true);
    if (overviewAfter.success) {
      const row = (overviewAfter.data as Array<{
        rider_id: string;
        outstanding_earnings: number;
        held_earnings: number;
        cash_payable: number;
        debt_outstanding: number;
        period_confirmed_cash: number;
      }>).find((r) => r.rider_id === rider.id);
      expect(row).toBeDefined();
      expect(Number(row!.outstanding_earnings)).toBe(0);
      expect(Number(row!.held_earnings)).toBe(1000);
      expect(Number(row!.cash_payable)).toBe(0);
      expect(Number(row!.debt_outstanding)).toBe(0);
      expect(Number(row!.period_confirmed_cash)).toBe(500);
    }

    const history = await getSettlementHistory(rider.id);
    expect(history.success, history.success ? '' : history.error).toBe(true);
    if (history.success) {
      const entries = history.data as unknown as Array<{
        origin?: string;
        week_start: string;
        week_end: string;
        cash_paid: number;
        total_earnings: number;
        penalties_applied: number;
      }>;
      const legacyEntry = entries.find((e) => e.origin === 'legacy_cutover');
      expect(legacyEntry).toMatchObject({
        week_start: '2026-11-02',
        week_end: '2026-11-08',
        cash_paid: 1000,
        total_earnings: 1000,
      });
      const liveEntry = entries.find((e) => e.origin === 'live');
      expect(liveEntry?.cash_paid).toBe(500);
      expect(liveEntry?.penalties_applied).toBe(100);
    }

    // Legacy weekly overwrite cannot recalculate or replace the preserved row.
    const legacyBefore = await supabaseAdmin
      .from('rider_settlements')
      .select('*')
      .eq('id', legacy.id)
      .single();
    const overwrite = await supabaseAdmin.rpc('settle_rider_week_with_penalties', {
      p_rider_id: rider.id,
      p_week_start: '2026-11-02',
      p_week_end: '2026-11-08',
      p_total_deliveries: 1,
      p_total_earnings: 1000,
      p_total_bonus: 0,
      p_notes: 'overwrite attempt',
      p_delivered_base_pay: 1000,
      p_delivered_return_pay: 0,
      p_delivered_peak_pay: 0,
    });
    expect(overwrite.error).toBeTruthy();
    expect(overwrite.error?.message).toMatch(/settlement ledger/i);
    const legacyAfter = await supabaseAdmin
      .from('rider_settlements')
      .select('*')
      .eq('id', legacy.id)
      .single();
    expect(legacyAfter.data).toEqual(legacyBefore.data);
    expect(await paymentsFor(rider.id)).toHaveLength(2);
  });

  it('flags overlaps, missing amounts, ambiguous payment attribution and debt/ledger variances without rewriting them', async () => {
    const rider = await newRider('FLAGS');
    await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-02',
      weekEnd: '2026-11-08',
      totalEarnings: 0,
      totalAmount: 0,
      settledAt: '2026-11-09T04:00:00.000Z',
    });
    await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-05',
      weekEnd: '2026-11-11',
      totalEarnings: 0,
      totalAmount: 0,
      settledAt: '2026-11-12T04:00:00.000Z',
    });
    // Covered by both overlapping settlements -> held for review.
    await newOrder(rider.id, {
      riderEarning: 400,
      riderBasePay: 400,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-06T06:00:00.000Z',
    });

    const ambiguousCash = await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-16',
      weekEnd: '2026-11-22',
      totalEarnings: 0,
      totalAmount: 300,
      settledAt: '2026-11-23T04:00:00.000Z',
    });
    // Missing amount in the same week; cannot be allocated.
    await newOrder(rider.id, {
      riderEarning: null,
      riderBasePay: null,
      riderReturnPay: null,
      riderPeakPay: null,
      deliveredAt: '2026-11-17T06:00:00.000Z',
    });
    // Applied deduction with no recorded applied date.
    await seedPenaltyReturn(rider.id, {
      penaltyAmount: 50,
      penaltyAppliedAt: null,
      penaltyAppliedSettlementId: ambiguousCash.id as string,
    });

    // Legacy settlement whose stored total differs from recomputed earnings;
    // one of its orders was soft-deleted later and must still stay preserved.
    await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-23',
      weekEnd: '2026-11-29',
      totalDeliveries: 2,
      totalEarnings: 200,
      totalAmount: 200,
      settledAt: '2026-11-30T04:00:00.000Z',
    });
    const orderI = await newOrder(rider.id, {
      riderEarning: 150,
      riderBasePay: 150,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-24T06:00:00.000Z',
    });
    const orderJ = await newOrder(rider.id, {
      riderEarning: 50,
      riderBasePay: 50,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-25T06:00:00.000Z',
    });
    await supabaseAdmin
      .from('orders')
      .update({ deleted_at: '2026-12-01T00:00:00.000Z' })
      .eq('id', orderJ);

    // Cancelled-after-pickup order with only a last-update timestamp.
    const cancelledOrder = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 80,
      riderBasePay: 80,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: null,
      updatedAt: '2026-11-13T06:00:00.000Z',
    });

    await supabaseAdmin
      .from('riders')
      .update({ total_settled: 0, outstanding_penalty_debt: 120 })
      .eq('id', rider.id);
    await simulatePreLedgerEarnings(rider.id);

    const summary = await runCutover(rider.id);
    expect(summary.earnings_inserted).toBe(5);
    expect(summary.ambiguous_earnings_held).toBe(1);
    expect(summary.legacy_settlements_mirrored).toBe(4);
    expect(summary.payments_created).toBe(2);
    expect(summary.earning_allocations_created).toBe(2);
    expect(summary.penalty_allocations_created).toBe(1);

    const facts = await factsFor(rider.id);
    const heldFact = facts.find((f) => f.source_kind === 'delivery' && Number(f.amount) === 400);
    expect(heldFact).toMatchObject({
      needs_review: true,
      review_reason: 'ambiguous: multiple legacy settlements cover this earning',
    });
    const missingAmountFact = facts.find((f) => f.source_kind === 'delivery' && f.amount === null);
    expect(missingAmountFact).toMatchObject({ needs_review: true });
    const softDeletedFact = facts.find((f) => f.source_id === orderJ);
    expect(softDeletedFact).toMatchObject({ amount: 50, needs_review: false });
    const cancelledFact = facts.find((f) => f.source_id === cancelledOrder);
    expect(cancelledFact).toMatchObject({
      source_kind: 'cancelled_after_pickup',
      amount: 80,
      earned_at: null,
      needs_review: true,
      review_reason: 'legacy cancelled order missing cancellation instant',
    });
    const allocs = await allocationsFor(rider.id);
    expect(allocs.filter((a) => a.kind === 'earning').map((a) => a.earning_id).sort()).toEqual(
      [facts.find((f) => f.source_id === orderI)!.id, softDeletedFact!.id].sort(),
    );

    const ledgerPosition = await position(rider.id);
    expect(Number(ledgerPosition.outstanding_earnings)).toBe(0);
    expect(Number(ledgerPosition.held_earnings)).toBe(480);
    expect(Number(ledgerPosition.held_count)).toBe(3);
    expect(Number(ledgerPosition.debt_outstanding)).toBe(120);
    expect(Number(ledgerPosition.cash_payable)).toBe(0);
    expect(Number(ledgerPosition.confirmed_paid_total)).toBe(500);

    const riderAfter = await riderRow(rider.id);
    expect(riderAfter.total_settled).toBe(0);
    expect(Number(riderAfter.outstanding_penalty_debt)).toBe(120);
    const preservedOrder = await supabaseAdmin
      .from('orders')
      .select('id, deleted_at')
      .eq('id', orderJ)
      .single();
    expect(preservedOrder.data?.deleted_at).toBe('2026-12-01T00:00:00+00:00');

    const findings = await reconciliation(rider.id);
    const categories = new Set(findings.map((f) => f.category));
    expect(categories.has('legacy_settlement_overlap')).toBe(true);
    expect(categories.has('held_earning')).toBe(true);
    expect(categories.has('missing_earning_amount')).toBe(true);
    expect(categories.has('missing_earning_date')).toBe(true);
    expect(categories.has('ambiguous_payment_attribution')).toBe(true);
    expect(categories.has('legacy_unexplained_movement')).toBe(true);
    expect(categories.has('penalty_missing_applied_date')).toBe(true);
    expect(categories.has('legacy_recomputed_earnings_variance')).toBe(true);
    expect(categories.has('rider_total_settled_variance')).toBe(true);

    const unexplained = findings.find((f) => f.category === 'legacy_unexplained_movement');
    expect(Number(unexplained?.amount)).toBe(-350);
    const recomputeVariance = findings.filter((f) => f.category === 'legacy_recomputed_earnings_variance');
    expect(recomputeVariance.some((f) => Number(f.amount) === -50)).toBe(true);
    const settledVariance = findings.find((f) => f.category === 'rider_total_settled_variance');
    expect(Number(settledVariance?.amount)).toBe(500);
  });

  it('backfills cancelled and return-leg earnings and lets them settle once', async () => {
    const rider = await newRider('KINDS');
    await newOrder(rider.id, {
      riderEarning: 100,
      riderBasePay: 100,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-12T06:00:00.000Z',
    });
    const cancelledOrder = await newOrder(rider.id, {
      orderStatus: 'cancelled',
      cancellationStage: 3,
      riderEarning: 80,
      riderBasePay: 80,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: null,
      updatedAt: '2026-11-13T06:00:00.000Z',
    });
    const returnOrder = await newOrder(rider.id, {
      riderEarning: 0,
      riderBasePay: 0,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-14T06:00:00.000Z',
    });
    const { data: returnRow, error: returnError } = await supabaseAdmin
      .from('order_returns')
      .insert({
        order_id: returnOrder,
        rider_id: rider.id,
        status: 'returned',
        return_leg_earning: 40,
        penalty_amount: 0,
        confirmed_at: '2026-11-14T08:00:00.000Z',
      })
      .select('id')
      .single();
    if (returnError || !returnRow) throw new Error(`seed return failed: ${returnError?.message ?? 'no row'}`);
    await simulatePreLedgerEarnings(rider.id);

    const summary = await runCutover(rider.id);
    expect(summary.earnings_inserted).toBe(4);
    expect(summary.legacy_settlements_mirrored).toBe(0);
    expect(summary.payments_created).toBe(0);

    const facts = await factsFor(rider.id);
    const returnFact = facts.find((f) => f.source_kind === 'return_leg');
    expect(returnFact).toMatchObject({
      source_id: returnRow.id,
      order_return_id: returnRow.id,
      amount: 40,
      base_pay: null,
      return_pay: 40,
      peak_pay: null,
      components_known: true,
      needs_review: false,
    });
    const cancelledFact = facts.find((f) => f.source_id === cancelledOrder);
    expect(cancelledFact).toMatchObject({
      source_kind: 'cancelled_after_pickup',
      amount: 80,
      base_pay: 80,
      earned_at: null,
      needs_review: true,
      review_reason: 'legacy cancelled order missing cancellation instant',
    });

    const before = await position(rider.id);
    expect(Number(before.outstanding_earnings)).toBe(140);
    expect(Number(before.held_earnings)).toBe(80);
    expect(Number(before.held_count)).toBe(1);
    expect(Number(before.cash_payable)).toBe(140);

    await signInAdmin();
    const reserved = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserved.success, reserved.success ? '' : reserved.error).toBe(true);
    if (!reserved.success) return;
    const snapshot = reserved.data as {
      id: string;
      earnings_total: number;
      items: Array<{ kind: string; source_kind?: string; amount: number }>;
    };
    expect(Number(snapshot.earnings_total)).toBe(140);
    expect(snapshot.items.map((i) => i.source_kind).sort()).toEqual(['delivery', 'return_leg']);

    const confirmed = await confirmRiderSettlement({ settlementId: snapshot.id });
    expect(confirmed.success, confirmed.success ? '' : confirmed.error).toBe(true);
    const after = await position(rider.id);
    expect(Number(after.outstanding_earnings)).toBe(0);
    expect(Number(after.held_earnings)).toBe(80);
    expect(Number(after.held_count)).toBe(1);
    expect(Number(after.confirmed_paid_total)).toBe(140);

    const findings = await reconciliation(rider.id);
    const missingDate = findings.filter((f) => f.category === 'missing_earning_date');
    expect(missingDate).toHaveLength(1);
    expect(missingDate[0]).toMatchObject({
      severity: 'review',
      rider_id: rider.id,
      source_kind: 'cancelled_after_pickup',
      source_id: cancelledFact!.id,
      amount: 80,
    });
    expect(findings.map((f) => f.category)).toEqual(['missing_earning_date']);
  });

  it('holds earnings covered by a legacy settlement whose recorded total is lower than the facts', async () => {
    const rider = await newRider('UNDER');
    await newOrder(rider.id, {
      riderEarning: 150,
      riderBasePay: 150,
      riderReturnPay: 0,
      riderPeakPay: 0,
      deliveredAt: '2026-11-04T06:00:00.000Z',
    });
    await seedLegacySettlement({
      riderId: rider.id,
      weekStart: '2026-11-02',
      weekEnd: '2026-11-08',
      totalDeliveries: 1,
      totalEarnings: 100,
      totalAmount: 100,
      settledAt: '2026-11-09T04:00:00.000Z',
    });
    await supabaseAdmin
      .from('riders')
      .update({ total_settled: 100, outstanding_penalty_debt: 0 })
      .eq('id', rider.id);
    await simulatePreLedgerEarnings(rider.id);

    const summary = await runCutover(rider.id);
    expect(summary.earnings_inserted).toBe(1);
    expect(summary.underrecorded_legacy_earnings_held).toBe(1);
    expect(summary.ambiguous_earnings_held).toBe(0);
    expect(summary.legacy_settlements_mirrored).toBe(1);
    expect(summary.payments_created).toBe(1);
    expect(summary.earning_allocations_created).toBe(0);

    const facts = await factsFor(rider.id);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      amount: 150,
      needs_review: true,
      review_reason: 'ambiguous: legacy settlement recorded earnings below covered facts',
    });

    const pos = await position(rider.id);
    expect(Number(pos.outstanding_earnings)).toBe(0);
    expect(Number(pos.held_earnings)).toBe(150);
    expect(Number(pos.held_count)).toBe(1);
    expect(Number(pos.cash_payable)).toBe(0);
    expect(Number(pos.confirmed_paid_total)).toBe(100);

    const findings = await reconciliation(rider.id);
    const categories = new Set(findings.map((f) => f.category));
    expect(categories.has('held_earning')).toBe(true);
    expect(categories.has('legacy_earning_allocation_variance')).toBe(true);
    expect(categories.has('legacy_recomputed_earnings_variance')).toBe(true);

    const reserve = await reserveRiderSettlement({ riderId: rider.id });
    expect(reserve.success).toBe(false);
  });
});
