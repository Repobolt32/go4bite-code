import { describe, it, expect, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { run } = require('../../../../scripts/reconcile-rider-ledgers.js') as {
  run: (args: {
    client: { query: (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[]; rowCount?: number }> };
    fix: boolean;
  }) => Promise<{ mismatches: unknown[]; protected: unknown[]; fixed: number }>;
};

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    name: 'R',
    total_settled: '0.00',
    ledger_sum: '149.00',
    protected: false,
    ...overrides,
  };
}

describe('HUNT-002 — rider ledger reconciliation', () => {
  it('--check passes with zero drift', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const result = await run({ client, fix: false });
    expect(result).toEqual({ mismatches: [], protected: [], fixed: 0 });
  });

  it('--check throws on drift without attempting a repair', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [row()] }) };
    await expect(run({ client, fix: false })).rejects.toThrow(/drift detected/);
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('--fix backfills and returns after convergence', async () => {
    const drift = [row()];
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: drift })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [] }),
    };
    const result = await run({ client, fix: true });
    expect(result.fixed).toBe(1);
    expect(result.mismatches).toEqual([row()]);
    expect(result.protected).toEqual([]);
    expect(client.query).toHaveBeenCalledTimes(3);
  });

  it('--fix throws when the backfill leaves fixable drift', async () => {
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [row()] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [row()] }),
    };
    await expect(run({ client, fix: true })).rejects.toThrow(/did not converge/);
  });

  it('--fix reports protected rows and refuses to claim success while drift remains', async () => {
    const protectedRow = row({ id: 'r2', protected: true });
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [protectedRow] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [protectedRow] }),
    };
    await expect(run({ client, fix: true })).rejects.toThrow(/protected ledger drift/);
    expect(client.query).toHaveBeenCalledTimes(3);
  });
});
