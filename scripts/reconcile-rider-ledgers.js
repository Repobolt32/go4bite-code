// HUNT-002: repeatable rider-ledger reconciliation.
//
// Truth side: rider_settlements rows are truth; riders.total_settled lags
// pre-RPC history (every observed mismatch has ledger_sum > total_settled).
//
// Usage:
//   node scripts/reconcile-rider-ledgers.mjs --check   # exit 1 on drift
//   node scripts/reconcile-rider-ledgers.mjs --fix     # backfill + re-check
//
// Reads SUPABASE_DB_URL from the environment (.env). Never prints secrets.

const EXPECTED_SETTLED_SQL = `(
  COALESCE((
    SELECT SUM(s.total_amount)
      FROM rider_settlements s
     WHERE s.rider_id = r.id
  ), 0)
  + COALESCE((
    SELECT SUM(p.amount)
      FROM rider_payments p
      JOIN rider_settlement_requests req ON req.id = p.settlement_id
     WHERE p.rider_id = r.id
       AND req.origin = 'live'
       AND req.status = 'confirmed'
  ), 0)
)`;

const RECONCILIATION_SQL = `
SELECT r.id, r.name, r.total_settled,
       ${EXPECTED_SETTLED_SQL} AS ledger_sum,
       (EXISTS (
          SELECT 1 FROM rider_settlement_requests req WHERE req.rider_id = r.id
        ) OR EXISTS (
          SELECT 1 FROM rider_payments p WHERE p.rider_id = r.id
        )) AS protected
FROM riders r
WHERE r.total_settled <> ${EXPECTED_SETTLED_SQL}
ORDER BY r.id;
`.trim();

const BACKFILL_SQL = `
UPDATE riders r
SET total_settled = ${EXPECTED_SETTLED_SQL}
WHERE r.total_settled <> ${EXPECTED_SETTLED_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM rider_settlement_requests req WHERE req.rider_id = r.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM rider_payments p WHERE p.rider_id = r.id
  );
`.trim();

async function findMismatches(client) {
  const { rows } = await client.query(RECONCILIATION_SQL);
  return rows.map((row) => ({ ...row, protected: Boolean(row.protected) }));
}

async function run({ client, fix }) {
  const before = await findMismatches(client);
  if (before.length === 0) {
    console.log('LEDGERS-OK: 0 mismatches');
    return { mismatches: [], protected: [], fixed: 0 };
  }
  const protectedRows = before.filter((r) => r.protected);
  console.log(`LEDGERS-DRIFT: ${before.length} mismatched rider(s)`);
  for (const r of before) {
    console.log(
      `  ${r.protected ? '[protected] ' : ''}${r.id} ${r.name} settled=${r.total_settled} ledger=${r.ledger_sum}`
    );
  }
  if (protectedRows.length > 0) {
    console.log(
      `LEDGERS-PROTECTED: ${protectedRows.length} rider(s) have ledger payment records and are never overwritten`
    );
  }
  let fixed = 0;
  if (fix) {
    const res = await client.query(BACKFILL_SQL);
    fixed = res.rowCount ?? 0;
    console.log(`LEDGERS-FIXED: ${fixed} rider row(s) backfilled to ledger sums`);
    const after = await findMismatches(client);
    const remainingFixable = after.filter((r) => !r.protected);
    console.log(
      `LEDGERS-AFTER: ${remainingFixable.length} fixable mismatch(es), ${after.filter((r) => r.protected).length} protected`
    );
    if (remainingFixable.length > 0) throw new Error('backfill did not converge');
    if (after.length > 0) {
      throw new Error('protected ledger drift requires manual review');
    }
    return { mismatches: before, protected: protectedRows, fixed };
  }
  throw new Error('drift detected (run with --fix to backfill)');
}

async function main() {
  const fix = process.argv.includes('--fix');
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
    await run({ client, fix });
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

module.exports = { RECONCILIATION_SQL, BACKFILL_SQL, findMismatches, run };
