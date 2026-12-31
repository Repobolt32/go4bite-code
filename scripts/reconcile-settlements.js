// HUNT-003: repeatable historical-settlement reconciliation (read-only).
//
// Legacy weekly settlement rows are preserved evidence. The old --fix repair
// path rewrote them from a delivered-only recomputation that omitted cancelled
// legs, return legs, penalties and carried debt, so repair is retired. The
// ledger cutover reconciliation (get_rider_settlement_reconciliation) owns
// discrepancy reporting and never rewrites payment history.
//
// Usage:
//   node scripts/reconcile-settlements.js --check   # exit 1 on drift
//   node scripts/reconcile-settlements.js --check --rider=<uuid>  # one rider
//   --fix is rejected explicitly (no stored rows are ever overwritten).
//
// Reads SUPABASE_DB_URL from the environment (.env). Never prints secrets.

function recomputeSettlement(orders) {
  let totalDeliveries = 0;
  let totalEarnings = 0;
  for (const order of orders) {
    totalDeliveries += 1;
    totalEarnings += Number(order.rider_earning) || 0;
  }
  return {
    totalDeliveries,
    totalEarnings,
    totalBonus: 0,
    totalAmount: totalEarnings,
  };
}

function istDatePart(value) {
  return new Date(new Date(value).getTime() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];
}

async function loadSettlements(client, riderId) {
  const { rows } = await client.query(
    `SELECT s.rider_id, s.week_start, s.week_end, s.total_deliveries, s.total_earnings,
            s.total_bonus, s.total_amount,
            (EXISTS (
               SELECT 1 FROM rider_settlement_requests req WHERE req.rider_id = s.rider_id
             ) OR EXISTS (
               SELECT 1 FROM rider_payments p WHERE p.rider_id = s.rider_id
             ) OR EXISTS (
               SELECT 1 FROM rider_earnings e WHERE e.rider_id = s.rider_id
             )) AS protected
     FROM rider_settlements s
     ${riderId ? 'WHERE s.rider_id = $1' : ''}
     ORDER BY s.week_start, s.rider_id`,
    riderId ? [riderId] : []
  );
  return rows;
}

async function loadWeekOrders(client, riderId, weekStart, weekEnd) {
  const startIso = new Date(`${weekStart}T00:00:00+05:30`).toISOString();
  const endIso = new Date(`${weekEnd}T23:59:59+05:30`).toISOString();
  const { rows } = await client.query(
    `SELECT rider_earning, delivered_at, batch_id FROM orders
     WHERE deleted_at IS NULL AND order_status = 'delivered' AND rider_id = $1
       AND delivered_at >= $2 AND delivered_at <= $3
     ORDER BY delivered_at ASC`,
    [riderId, startIso, endIso]
  );
  return rows;
}

function same(a, b) {
  return (
    Number(a.total_deliveries) === b.totalDeliveries &&
    Number(a.total_earnings) === b.totalEarnings &&
    Number(a.total_bonus) === b.totalBonus &&
    Number(a.total_amount) === b.totalAmount
  );
}

async function findMismatches(client, riderId = null) {
  const out = [];
  for (const s of await loadSettlements(client, riderId)) {
    const weekStart = istDatePart(s.week_start);
    const weekEnd = istDatePart(s.week_end);
    const orders = await loadWeekOrders(client, s.rider_id, weekStart, weekEnd);
    const recomputed = recomputeSettlement(orders);
    if (!same(s, recomputed)) {
      out.push({
        stored: s,
        weekStart,
        weekEnd,
        recomputed,
        orderCount: orders.length,
        protected: Boolean(s.protected),
      });
    }
  }
  return out;
}

async function run({ client, fix, riderId = null }) {
  const before = await findMismatches(client, riderId);
  if (before.length === 0) {
    console.log('SETTLEMENTS-OK: 0 mismatches');
    return { mismatches: [], fixed: 0 };
  }
  console.log(`SETTLEMENTS-DRIFT: ${before.length} mismatched row(s)`);
  const protectedRows = before.filter((m) => m.protected);
  const fixable = before.filter((m) => !m.protected);
  for (const m of before) {
    const s = m.stored;
    console.log(
      `  ${m.protected ? '[protected] ' : ''}rider=${String(s.rider_id).slice(0, 8)} week=${m.weekStart} stored=(d=${s.total_deliveries},e=${s.total_earnings},b=${s.total_bonus},t=${s.total_amount}) recomputed=(d=${m.recomputed.totalDeliveries},e=${m.recomputed.totalEarnings},b=${m.recomputed.totalBonus},t=${m.recomputed.totalAmount}) orders=${m.orderCount}`
    );
  }
  if (protectedRows.length > 0) {
    console.log(
      `SETTLEMENTS-PROTECTED: ${protectedRows.length} row(s) have ledger payment authority and are never overwritten`
    );
  }
  if (fix) {
    throw new Error(
      'SETTLEMENTS-FIX-RETIRED: legacy settlement rows are preserved; use get_rider_settlement_reconciliation'
    );
  }
  if (fixable.length > 0) {
    throw new Error('drift detected (read-only reconciliation; repair is retired)');
  }
  throw new Error('drift detected on protected settlement rows (manual review required)');
}

async function main() {
  const fix = process.argv.includes('--fix');
  // Optional scope for callers that own only one rider's rows (E2E specs run
  // against a shared live database). Defaults to every settlement row.
  const riderArg = process.argv.find((arg) => arg.startsWith('--rider='));
  const riderId = riderArg ? riderArg.slice('--rider='.length) : null;
  const dotenv = require('dotenv');
  dotenv.config();
  const { Client } = require('pg');
  if (!process.env.SUPABASE_DB_URL) throw new Error('SUPABASE_DB_URL is not configured');
  const client = new Client({
    connectionString: process.env.SUPABASE_DB_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await run({ client, fix, riderId });
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`RECONCILE-FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { recomputeSettlement, findMismatches, run };
