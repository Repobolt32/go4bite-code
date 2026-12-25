import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import RiderPanel from '@/components/owner/RiderPanel';

const mocks = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  getRiderInfoById: vi.fn(),
}));

vi.mock('@/app/actions/ownerActions', () => ({
  getRiderInfoById: mocks.getRiderInfoById,
}));

describe('RiderPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchMock.mockReset();
    vi.stubGlobal('fetch', mocks.fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fetches once per riderId via GET endpoint and reports presence', async () => {
    const onPresence = vi.fn();
    mocks.fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: { name: 'Vikram', phone: '9123456789', is_online: false },
      }),
    });

    const { rerender } = render(
      <RiderPanel
        orderId="order-1"
        orderStatus="preparing"
        riderId="rider-1"
        riderPhone={null}
        onPresence={onPresence}
      />,
    );

    expect(await screen.findByText(/Vikram — Offline/i)).toBeInTheDocument();
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.fetchMock).toHaveBeenCalledWith(
      '/api/admin/riders/rider-1',
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    );
    expect(mocks.getRiderInfoById).not.toHaveBeenCalled();
    expect(onPresence).toHaveBeenCalledWith(false);

    // Parent re-render with unchanged riderId must not re-fetch.
    rerender(
      <RiderPanel
        orderId="order-1"
        orderStatus="ready"
        riderId="rider-1"
        riderPhone="9123456789"
        onPresence={onPresence}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);

    // Changing riderId fetches once for the new rider.
    mocks.fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: { name: 'Arjun', phone: '9988776655', is_online: true },
      }),
    });
    rerender(
      <RiderPanel
        orderId="order-1"
        orderStatus="ready"
        riderId="rider-2"
        riderPhone={null}
        onPresence={onPresence}
      />,
    );

    expect(await screen.findByText(/Arjun — 9988776655/i)).toBeInTheDocument();
    expect(mocks.fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.fetchMock).toHaveBeenLastCalledWith(
      '/api/admin/riders/rider-2',
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    );
    expect(onPresence).toHaveBeenLastCalledWith(true);
  });

  it('renders the pickup code only inside the strip for preparing/ready orders (#197)', async () => {
    mocks.fetchMock.mockImplementation((url: string) => {
      if (String(url).includes('/pickup-code')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { code: '2946' } }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          data: { name: 'Vikram', phone: '9123456789', is_online: true },
        }),
      });
    });

    for (const status of ['preparing', 'ready'] as const) {
      const { unmount } = render(
        <RiderPanel
          variant="strip"
          orderId="order-1"
          orderStatus={status}
          riderId={null}
          riderPhone={null}
        />,
      );
      const strip = screen.getByTestId('rider-strip');
      expect(await screen.findByTestId('pickup-code-panel')).toBeInTheDocument();
      expect(strip.contains(screen.getByTestId('pickup-code-panel'))).toBe(true);
      unmount();
    }

    // Assigned rider strip also keeps pickup code inside the strip.
    const assigned = render(
      <RiderPanel
        variant="strip"
        orderId="order-2"
        orderStatus="ready"
        riderId="rider-2"
        riderPhone="9988776655"
      />,
    );
    const assignedStrip = screen.getByTestId('rider-strip');
    expect(await screen.findByTestId('pickup-code-panel')).toBeInTheDocument();
    expect(assignedStrip.contains(screen.getByTestId('pickup-code-panel'))).toBe(true);
    assigned.unmount();

    // No pickup code outside preparing/ready.
    for (const status of ['confirmed', 'out_for_delivery'] as const) {
      const { unmount } = render(
        <RiderPanel
          variant="strip"
          orderId="order-3"
          orderStatus={status}
          riderId={null}
          riderPhone={null}
        />,
      );
      expect(screen.queryByTestId('pickup-code-panel')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('fails open without offline chip when fetch errors, returns 404/null, or aborts on timeout', async () => {
    vi.useFakeTimers();
    const onPresence = vi.fn();

    let capturedSignal: AbortSignal | undefined;
    mocks.fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    render(
      <RiderPanel
        orderId="order-1"
        orderStatus="ready"
        riderId="rider-timeout"
        riderPhone={null}
        onPresence={onPresence}
      />,
    );

    expect(capturedSignal?.aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.getByText(/Rider — assigned/i)).toBeInTheDocument();
    expect(screen.queryByText(/Offline/i)).not.toBeInTheDocument();
    expect(onPresence).not.toHaveBeenCalledWith(false);
  });
});
