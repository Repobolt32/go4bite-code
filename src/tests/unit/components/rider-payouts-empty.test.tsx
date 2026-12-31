import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@/app/actions/settlementActions', () => ({
  getRiderSettlementOverview: vi.fn(() => Promise.resolve({ success: true, data: [] })),
  reserveRiderSettlement: vi.fn(),
  confirmRiderSettlement: vi.fn(),
  cancelRiderSettlement: vi.fn(),
}));

import RiderPayoutsPanel from '@/components/owner/RiderPayoutsPanel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RiderPayoutsPanel empty state', () => {
  it('explains which riders appear when the table is empty', async () => {
    render(<RiderPayoutsPanel />);

    expect(await screen.findByText(/No rider payouts this week/i)).toBeInTheDocument();
    expect(screen.getByText(/unpaid earnings, penalties, debt, or settlement activity/i)).toBeInTheDocument();
  });
});
