import { describe, expect, it } from 'vitest';
import { planMigrations } from '../../../../scripts/apply_migrations.mjs';

const ADDITIVE = 'supabase/migrations/20261229000000_review_214_215_hardening.sql';
const DESTRUCTIVE = 'supabase/migrations/20261228000006_retire_superseded_batch_rpcs.sql';

describe('apply_migrations destructive contract gate', () => {
  it('skips an unrecorded destructive migration by default while additive stays pending', () => {
    const plan = planMigrations([ADDITIVE, DESTRUCTIVE], new Set<string>(), {
      allowDestructive: false,
    });
    expect(plan).toEqual([
      { relPath: ADDITIVE, version: '20261229000000', action: 'run' },
      { relPath: DESTRUCTIVE, version: '20261228000006', action: 'skip-destructive' },
    ]);
  });

  it('includes the destructive migration only when explicitly opted in', () => {
    const plan = planMigrations([ADDITIVE, DESTRUCTIVE], new Set<string>(), {
      allowDestructive: true,
    });
    expect(plan).toEqual([
      { relPath: ADDITIVE, version: '20261229000000', action: 'run' },
      { relPath: DESTRUCTIVE, version: '20261228000006', action: 'run' },
    ]);
  });

  it('skips already-recorded migrations', () => {
    const plan = planMigrations([ADDITIVE, DESTRUCTIVE], new Set(['20261229000000']), {
      allowDestructive: false,
    });
    expect(plan).toEqual([
      { relPath: ADDITIVE, version: '20261229000000', action: 'skip-recorded' },
      { relPath: DESTRUCTIVE, version: '20261228000006', action: 'skip-destructive' },
    ]);
  });
});
