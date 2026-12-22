import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MIGRATION_PATH = resolve(
  'supabase/migrations/20261222000003_settlement_breakdown_snapshots.sql',
);

describe('20261222000003_settlement_breakdown_snapshots migration', () => {
  it('adds delivered component snapshot columns to rider_settlements', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/ALTER TABLE public\.rider_settlements/i);
    expect(sql).toMatch(/delivered_base_pay\s+NUMERIC\(10,2\)\s+NOT\s+NULL\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/delivered_return_pay\s+NUMERIC\(10,2\)\s+NOT\s+NULL\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/delivered_peak_pay\s+NUMERIC\(10,2\)\s+NOT\s+NULL\s+DEFAULT\s+0/i);
  });

  it('replaces settle_rider_week_with_penalties with search_path pin, snapshot params, and service_role-only grants', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toMatch(/DROP FUNCTION IF EXISTS public\.settle_rider_week_with_penalties\(uuid,\s*date,\s*date,\s*integer,\s*numeric,\s*numeric,\s*text\)/i);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.settle_rider_week_with_penalties\(/i);
    expect(sql).toMatch(/p_delivered_base_pay\s+NUMERIC\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/p_delivered_return_pay\s+NUMERIC\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/p_delivered_peak_pay\s+NUMERIC\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/SET\s+search_path\s*=\s*public/i);
    expect(sql).toMatch(/pg_advisory_xact_lock/i);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.settle_rider_week_with_penalties\(uuid,\s*date,\s*date,\s*integer,\s*numeric,\s*numeric,\s*text,\s*numeric,\s*numeric,\s*numeric\)\s+FROM PUBLIC, anon, authenticated/i);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.settle_rider_week_with_penalties\(uuid,\s*date,\s*date,\s*integer,\s*numeric,\s*numeric,\s*text,\s*numeric,\s*numeric,\s*numeric\)\s+TO service_role/i);
  });
});
