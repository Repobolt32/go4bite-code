import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(process.cwd(), 'supabase', 'migrations');
const RUNNER = join(process.cwd(), 'scripts', 'apply_migrations.mjs');
const COVER_FROM = '20260914000000';
const DESTRUCTIVE_LAST = '20261228000006_retire_superseded_batch_rpcs.sql';
// 20261228000005 wraps the v2 acceptance RPC defined by 20261228120000, so it
// must run after it even though its version prefix sorts earlier.
const ORDERED_DEPENDENCIES: Array<[string, string]> = [
  [
    '20261228120000_automatic_batch_acceptance_hardening.sql',
    '20261228000005_legacy_invalid_batch_normalization.sql',
  ],
];

function runnerFiles(): string[] {
  const src = readFileSync(RUNNER, 'utf8');
  const match = src.match(/const\s+files\s*=\s*\[([\s\S]*?)\]/);
  if (!match) throw new Error('files array not found in apply_migrations.mjs');
  return [...match[1].matchAll(/'([^']+\.sql)'/g)].map((m) =>
    m[1].replace(/^supabase\/migrations\//, '')
  );
}

describe('CS-04 — migration runner covers all hardening migrations', () => {
  const onDisk = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && f >= COVER_FROM)
    .sort();
  const inRunner = runnerFiles();

  it('parses the runner allowlist', () => {
    expect(inRunner.length).toBeGreaterThan(10);
  });

  it('every migration >= 20260914000000 is in the runner allowlist', () => {
    const missing = onDisk.filter((f) => !inRunner.includes(f));
    expect(missing, `runner missing: ${missing.join(', ')}`).toEqual([]);
  });

  it('runner contains no files that do not exist on disk', () => {
    const ghost = inRunner.filter((f) => !onDisk.includes(f) && f >= COVER_FROM);
    expect(ghost, `runner lists nonexistent: ${ghost.join(', ')}`).toEqual([]);
  });

  it('lists each migration exactly once', () => {
    const dupes = inRunner.filter((f, i) => inRunner.indexOf(f) !== i);
    expect(dupes).toEqual([]);
  });

  it('keeps additive migrations chronological and the destructive contract migration last', () => {
    expect(inRunner.at(-1)).toBe(DESTRUCTIVE_LAST);
    const additive = inRunner.slice(0, -1);
    const expected = [...additive].sort();
    for (const [before, after] of ORDERED_DEPENDENCIES) {
      const [entry] = expected.splice(expected.indexOf(after), 1);
      expected.splice(expected.indexOf(before) + 1, 0, entry);
    }
    expect(additive).toEqual(expected);
  });
});
