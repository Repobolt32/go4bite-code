import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import BellNotification from '@/components/owner/BellNotification';
import type { OrderRecord } from '@/types/orders';

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const confirmedOrder = {
  id: '00000000-0000-0000-0000-000000000001',
  friendly_id: '#1001',
  customer_name: 'Test Customer',
  customer_phone: '9876543210',
  order_status: 'confirmed',
  total_amount: 500,
  items: [{ name: 'Test Item', quantity: 2, price: 250 }],
  created_at: '2026-05-19T10:00:00Z',
} as unknown as OrderRecord;

class MockAudio {
  loop = false;
  currentTime = 0;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  constructor() {
    audioInstances.push(this);
  }
}

let audioInstances: MockAudio[] = [];

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
}

function setVisibility(hidden: boolean) {
  setDocumentHidden(hidden);
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('BellNotification online/visibility gating', () => {
  beforeEach(() => {
    audioInstances = [];
    vi.stubGlobal('Audio', MockAudio);
    setDocumentHidden(false);
    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setDocumentHidden(false);
  });

  it('plays the alert while online and a confirmed order is actionable', () => {
    render(<BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled />);

    expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();
    expect(audioInstances).toHaveLength(1);
    expect(audioInstances[0].loop).toBe(true);
    expect(audioInstances[0].play).toHaveBeenCalledTimes(1);
  });

  it('stays silent offline while keeping the order visible as a badge', () => {
    render(<BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled={false} />);

    expect(screen.getByTestId('new-order-popup')).toBeInTheDocument();
    expect(audioInstances).toHaveLength(0);
  });

  it('stops audio immediately when toggled offline and only rings again online', () => {
    const { rerender } = render(
      <BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled />,
    );
    expect(audioInstances).toHaveLength(1);

    rerender(<BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled={false} />);
    expect(audioInstances[0].pause).toHaveBeenCalledTimes(1);
    expect(audioInstances[0].currentTime).toBe(0);
    // Offline must not create replacement audio.
    expect(audioInstances).toHaveLength(1);

    rerender(<BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled />);
    expect(audioInstances).toHaveLength(2);
    expect(audioInstances[1].play).toHaveBeenCalledTimes(1);
  });

  it('stops audio when the last confirmed order is dismissed', () => {
    render(<BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled />);
    expect(audioInstances).toHaveLength(1);

    fireEvent.click(screen.getByTestId('close-new-order-popup'));

    expect(audioInstances[0].pause).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('new-order-popup')).toBeNull();
  });

  it('stops audio while the tab is hidden and resumes on visibility restore', () => {
    render(<BellNotification orders={[confirmedOrder]} onAccept={vi.fn()} audioEnabled />);
    expect(audioInstances).toHaveLength(1);

    setVisibility(true);
    expect(audioInstances[0].pause).toHaveBeenCalledTimes(1);
    expect(audioInstances).toHaveLength(1);

    setVisibility(false);
    expect(audioInstances).toHaveLength(2);
    expect(audioInstances[1].play).toHaveBeenCalledTimes(1);
  });
});
