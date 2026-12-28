import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf8');

function extractBody(source: string, fnName: string): string {
  const marker = `export async function ${fnName}(`;
  const start = source.indexOf(marker);
  if (start === -1) return '';
  const next = source.indexOf('\nexport async function ', start + marker.length);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

describe('no per-pair Google loops (BUG-061)', () => {
  const riderActions = read('../../../../src/app/actions/riderActions.server.ts');
  const riderOffersBody = extractBody(riderActions, 'getOffersForRider');

  it('rider advisory sweep contains no pairwise Google call (expected fail until B5)', () => {
    expect(riderOffersBody).not.toMatch(/getGoogleMapsRouteData\s*\(/);
  });

  it('rider automatic second-order offer path resolves routes through the cached/estimated leg resolver', () => {
    expect(riderOffersBody).not.toMatch(/getGoogleMapsRouteMatrixData\s*\(/);
    expect(riderOffersBody).not.toMatch(/getGoogleMapsTripRouteData\s*\(/);
    expect(riderOffersBody).toMatch(/resolveCachedOrEstimatedLeg/);
  });
});
