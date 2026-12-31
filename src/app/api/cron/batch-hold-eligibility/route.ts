import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { checkCronAuth } from '@/lib/cronAuth';
import { recordCronHeartbeat } from '@/lib/cronHeartbeat';
import { runBatchHoldEligibilitySweep } from '@/lib/batchHoldAlerts';

export async function GET(req: NextRequest) {
  const auth = checkCronAuth(req);
  if (!auth.ok) {
    if (auth.status === 503) logger.error(`[cron/batch-hold-eligibility] ${auth.error}`);
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const summary = await runBatchHoldEligibilitySweep();
    logger.log('[cron/batch-hold-eligibility] summary:', summary);

    const failedOnly = summary.errors > 0 && summary.ridersChecked === 0 && summary.expiredResolved === 0;
    await recordCronHeartbeat(
      'batch-hold-eligibility',
      failedOnly ? 'error' : 'ok',
      summary,
    );

    return NextResponse.json(summary);
  } catch (err) {
    logger.error('[cron/batch-hold-eligibility] sweep error:', err);
    await recordCronHeartbeat(
      'batch-hold-eligibility',
      'error',
      err instanceof Error ? err.message : 'sweep error',
    );
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
