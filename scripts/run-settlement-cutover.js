// Spec #219 ticket #224: additive, repeatable rider settlement cutover.
//
// Usage:
//   node scripts/run-settlement-cutover.js                 # cutover all riders
//   node scripts/run-settlement-cutover.js --rider=<uuid>  # cutover one rider
//   node scripts/run-settlement-cutover.js --reconcile     # report only
//   node scripts/run-settlement-cutover.js --json          # machine output
//
// Reads SUPABASE_DB_URL from the environment (.env). Never prints secrets.
// Re-running is idempotent: existing facts, mirrored settlements, payments and
// allocations are never duplicated or overwritten.

async function main() {
  const dotenv = require('dotenv');
  dotenv.config();
  const { Client } = require('pg');
  if (!process.env.SUPABASE_DB_URL) throw new Error('SUPABASE_DB_URL is not configured');

  const riderArg = process.argv.find((arg) => arg.startsWith('--rider='));
  const riderId = riderArg ? riderArg.slice('--rider='.length) : null;
  const reconcileOnly = process.argv.includes('--reconcile') || process.argv.includes('--reconcile-only');
  const asJson = process.argv.includes('--json');

  const client = new Client({
    connectionString: process.env.SUPABASE_DB_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    const scope = riderId ? [riderId] : null;
    let summary = null;
    if (!reconcileOnly) {
      const { rows } = await client.query(
        'SELECT public.run_rider_settlement_cutover($1::uuid[]) AS result',
        [scope],
      );
      summary = rows[0]?.result ?? null;
    }
    const { rows: findings } = await client.query(
      `SELECT category, severity, rider_id, legacy_settlement_id, source_kind, source_id, amount, detail
         FROM public.get_rider_settlement_reconciliation($1::uuid[])`,
      [scope],
    );

    if (asJson) {
      console.log(JSON.stringify({ summary, findings }, null, 2));
    } else {
      if (summary) {
        console.log(
          `CUTOVER-OK: earnings=${summary.earnings_inserted} held=${summary.ambiguous_earnings_held} ` +
            `legacy=${summary.legacy_settlements_mirrored} payments=${summary.payments_created} ` +
            `earning_allocs=${summary.earning_allocations_created} penalty_allocs=${summary.penalty_allocations_created} ` +
            `discrepancies=${summary.discrepancy_count}`
        );
      }
      console.log(`RECONCILIATION: ${findings.length} finding(s)`);
      for (const finding of findings) {
        console.log(
          `  [${finding.severity}] ${finding.category} rider=${finding.rider_id ?? '-'} ` +
            `amount=${finding.amount ?? '-'} detail=${JSON.stringify(finding.detail)}`
        );
      }
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`CUTOVER-FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}
