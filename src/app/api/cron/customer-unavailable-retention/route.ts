import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { checkCronAuth } from '@/lib/cronAuth';
import { recordCronHeartbeat } from '@/lib/cronHeartbeat';
import { purgeExpiredCustomerUnavailableEvidence } from '@/lib/customerUnavailableRetention';

export async function GET(req: NextRequest) {
  const auth = checkCronAuth(req);
  if (!auth.ok) {
    if (auth.status === 503) logger.error(`[cron/customer-unavailable-retention] ${auth.error}`);
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const summary = await purgeExpiredCustomerUnavailableEvidence(50);
    logger.log('[cron/customer-unavailable-retention] summary:', summary);

    if (summary.failed > 0 && summary.purged === 0 && summary.skipped === 0) {
      await recordCronHeartbeat('customer-unavailable-retention', 'error', summary);
    } else {
      await recordCronHeartbeat('customer-unavailable-retention', 'ok', summary);
    }

    return NextResponse.json(summary);
  } catch (err) {
    logger.error('[cron/customer-unavailable-retention] sweep error:', err);
    await recordCronHeartbeat(
      'customer-unavailable-retention',
      'error',
      err instanceof Error ? err.message : 'sweep error',
    );
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
